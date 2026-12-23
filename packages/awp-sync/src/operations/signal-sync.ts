/**
 * Reputation signal sync operations.
 *
 * Exports signals from local reputation profiles and imports
 * signals from remote workspaces with deduplication.
 */

import { lstat, readdir, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { REPUTATION_DIR, MANIFEST_PATH } from "@agent-workspace/core";
import {
  atomicWriteFile,
  withFileLock,
  withStoreLock,
  loadJsonFile,
  updateDimension,
  stripUndefined,
  stringifyDocument,
} from "@agent-workspace/utils";
import type { ReputationDimension } from "@agent-workspace/core";
import type {
  ExportedSignalBatch,
  ExportedSignal,
  SignalSyncResult,
  UnreadableSignalFile,
} from "../types.js";
import { NotARecordError, readRecordFile, unreadableReason } from "../record-file.js";

/** The readable profiles in a reputation folder, the files that could not be read, and the non-records */
async function readProfiles(repDir: string): Promise<{
  profiles: { file: string; data: Record<string, unknown> }[];
  unreadable: UnreadableSignalFile[];
  notRecords: string[];
}> {
  const out = {
    profiles: [] as { file: string; data: Record<string, unknown> }[],
    unreadable: [] as UnreadableSignalFile[],
    notRecords: [] as string[],
  };
  let files: string[];
  try {
    files = await readdir(repDir);
  } catch {
    return out;
  }
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    try {
      const { data } = await readRecordFile(join(repDir, file));
      out.profiles.push({ file, data });
    } catch (err) {
      // Plain notes without frontmatter are not a profile anybody's signals could be in
      if (err instanceof NotARecordError) out.notRecords.push(`${REPUTATION_DIR}/${file}`);
      else out.unreadable.push({ path: `${REPUTATION_DIR}/${file}`, reason: unreadableReason(err) });
    }
  }
  return out;
}

/**
 * Export reputation signals from a workspace since a given timestamp.
 */
export async function exportSignals(
  workspace: string,
  since: string
): Promise<ExportedSignalBatch> {
  const repDir = join(workspace, REPUTATION_DIR);
  const sinceDate = new Date(since);
  const signals: ExportedSignal[] = [];

  // Read workspace manifest for source info
  const manifestPath = join(workspace, MANIFEST_PATH);
  const manifest = await loadJsonFile<Record<string, unknown>>(manifestPath);
  const agentInfo = manifest?.agent as Record<string, string> | undefined;

  // Files that cannot be read are reported in the batch; the signals of every
  // readable profile are exported all the same
  const { profiles, unreadable, notRecords } = await readProfiles(repDir);
  for (const { data } of profiles) {
    const profileSignals = (data.signals as Array<Record<string, unknown>>) || [];
    const subjectDid = data.agentDid as string;
    const subjectName = data.agentName as string;

    for (const sig of profileSignals) {
      const sigTimestamp = new Date(sig.timestamp as string);
      if (sigTimestamp > sinceDate) {
        signals.push({
          subjectDid,
          subjectName,
          signal: {
            source: sig.source as string,
            dimension: sig.dimension as string,
            domain: sig.domain as string | undefined,
            score: sig.score as number,
            timestamp: sig.timestamp as string,
            evidence: sig.evidence as string | undefined,
            message: sig.message as string | undefined,
          },
        });
      }
    }
  }

  return {
    sourceWorkspace: (manifest?.name as string) || "unknown",
    sourceAgentDid: agentInfo?.did || "unknown",
    exportedAt: new Date().toISOString(),
    signals,
    unreadable,
    notRecords,
  };
}

/**
 * Import reputation signals into a workspace.
 *
 * For each signal:
 * 1. Find or create the reputation profile for the subject agent
 * 2. Deduplicate by (source, dimension, timestamp)
 * 3. Append new signals
 * 4. Recalculate dimension scores via EWMA
 *
 * A subject without a readable profile gets none created while another profile
 * cannot be read (it may be theirs), or where the new file would replace one: its
 * signals are held back and reported. Everything else is imported. The result's
 * `unreadable` lists this workspace's reputation files that could not be read.
 */
export function importSignals(
  workspace: string,
  batch: ExportedSignalBatch
): Promise<SignalSyncResult> {
  // One store-lock hold for the whole batch: find-or-create must not race a store session
  return withStoreLock(workspace, () => importSignalsLocked(workspace, batch));
}

async function importSignalsLocked(
  workspace: string,
  batch: ExportedSignalBatch
): Promise<SignalSyncResult> {
  const repDir = join(workspace, REPUTATION_DIR);
  await mkdir(repDir, { recursive: true });

  // Group signals by subject DID
  const bySubject = new Map<string, ExportedSignal[]>();
  for (const exported of batch.signals) {
    const key = exported.subjectDid;
    const existing = bySubject.get(key);
    if (existing) {
      existing.push(exported);
    } else {
      bySubject.set(key, [exported]);
    }
  }

  let totalImported = 0;
  const { profiles, unreadable, notRecords } = await readProfiles(repDir);
  const heldBack: SignalSyncResult["heldBack"] = [];

  for (const [subjectDid, signals] of bySubject) {
    // Find existing profile by scanning reputation dir for matching agentDid
    const found = profiles.find((p) => p.data.agentDid === subjectDid);

    if (found) {
      // Every signal already in the profile as read: nothing to import, nothing to re-read
      const present = new Set(
        ((found.data.signals as Array<Record<string, unknown>>) || []).map(
          (s) => `${s.source}:${s.dimension}:${s.timestamp}`
        )
      );
      const key = ({ signal: s }: ExportedSignal) => `${s.source}:${s.dimension}:${s.timestamp}`;
      if (signals.every((e) => present.has(key(e)))) continue;
      // Update existing profile
      const imported = await updateExistingProfile(join(repDir, found.file), signals);
      totalImported += imported;
    } else {
      // A profile that could not be read may be this subject's: a second one would
      // split its signals, so nothing is created until the file is fixed
      if (unreadable.length > 0) {
        heldBack.push({
          subjectDid,
          reason: `no readable profile, and ${unreadable.map((f) => f.path).join(", ")} could not be read`,
        });
        continue;
      }
      // Create new profile from first signal's subject info
      const firstSignal = signals[0];
      const slug = subjectDid.replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-");
      const newPath = join(repDir, `${slug}.md`);
      // No readable profile declares this DID, yet the file a new one would be written
      // to is there: it is not a record, or belongs to someone else. Never replace it.
      if (await entryExists(newPath)) {
        heldBack.push({
          subjectDid,
          reason: `refusing to overwrite ${REPUTATION_DIR}/${slug}.md: the file exists but is not a readable reputation profile for ${subjectDid}`,
        });
        continue;
      }
      const imported = await createProfileWithSignals(newPath, firstSignal, signals);
      totalImported += imported;
    }
  }

  return { imported: totalImported, unreadable, heldBack, notRecords };
}

/** Whether `path` has a directory entry, including a symlink whose target is gone. */
async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Update an existing reputation profile with new signals (deduplicated) */
async function updateExistingProfile(
  profilePath: string,
  signals: ExportedSignal[]
): Promise<number> {
  let imported = 0;

  await withFileLock(profilePath, async () => {
    const { data, content } = await readRecordFile(profilePath);

    const existingSignals = (data.signals as Array<Record<string, unknown>>) || [];
    const existingKeys = new Set(
      existingSignals.map(
        (s) => `${s.source}:${s.dimension}:${s.timestamp}`
      )
    );

    if (!data.dimensions) data.dimensions = {};

    for (const exported of signals) {
      const key = `${exported.signal.source}:${exported.signal.dimension}:${exported.signal.timestamp}`;
      if (existingKeys.has(key)) continue; // Deduplicate

      // Append signal
      existingSignals.push({
        source: exported.signal.source,
        dimension: exported.signal.dimension,
        domain: exported.signal.domain,
        score: exported.signal.score,
        timestamp: exported.signal.timestamp,
        evidence: exported.signal.evidence,
        message: exported.signal.message,
      });

      // Update dimension score via EWMA
      const dim = exported.signal.dimension;
      if (dim !== "domain-competence") {
        (data.dimensions as Record<string, unknown>)[dim] = updateDimension(
          (data.dimensions as Record<string, ReputationDimension | undefined>)[dim],
          exported.signal.score,
          new Date(exported.signal.timestamp)
        );
      }

      imported++;
    }

    // Nothing new: the profile is left as it is
    if (imported === 0) return;

    data.signals = existingSignals;
    data.lastUpdated = new Date().toISOString();

    const output = stringifyDocument(content, stripUndefined(data) as Record<string, unknown>);
    await atomicWriteFile(profilePath, output);
  });

  return imported;
}

/** Create a new reputation profile with initial signals */
async function createProfileWithSignals(
  profilePath: string,
  firstSignal: ExportedSignal,
  signals: ExportedSignal[]
): Promise<number> {
  const now = new Date().toISOString();
  const data: Record<string, unknown> = {
    awp: "0.4.0",
    rdp: "1.0",
    type: "reputation-profile",
    id: `reputation:${firstSignal.subjectDid.replace(/[^a-z0-9]/g, "-")}`,
    agentDid: firstSignal.subjectDid,
    agentName: firstSignal.subjectName,
    lastUpdated: now,
    dimensions: {},
    signals: [],
  };

  let imported = 0;

  for (const exported of signals) {
    (data.signals as unknown[]).push({
      source: exported.signal.source,
      dimension: exported.signal.dimension,
      domain: exported.signal.domain,
      score: exported.signal.score,
      timestamp: exported.signal.timestamp,
      evidence: exported.signal.evidence,
      message: exported.signal.message,
    });

    const dim = exported.signal.dimension;
    if (dim !== "domain-competence") {
      (data.dimensions as Record<string, unknown>)[dim] = updateDimension(
        (data.dimensions as Record<string, ReputationDimension | undefined>)[dim],
        exported.signal.score,
        new Date(exported.signal.timestamp)
      );
    }

    imported++;
  }

  const content = `\n# Reputation Profile: ${firstSignal.subjectName}\n\nSynced reputation profile.\n`;
  const output = stringifyDocument(content, stripUndefined(data) as Record<string, unknown>);
  await atomicWriteFile(profilePath, output);

  return imported;
}
