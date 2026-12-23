/**
 * The human side of the enforcing gate: modes, the approver key, and the
 * decisions on what sessions asked for. Everything that loosens the gate asks
 * for the approver's passphrase, typed at the terminal.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  approvalPaths,
  ApproverKeyError,
  loadTrustAnchor,
  PASSPHRASE_MIN,
  policySignatureProblem,
  type GrantScope,
} from "@agent-workspace/utils/gate-approval";
import { GATE_TAMPER_CLASS } from "@agent-workspace/utils/gate-tamper";
import { fleetDir, isFleetWorkspace } from "../lib/gate-fast.js";
import { loadFleetPolicy } from "../lib/gate.js";
import {
  decideGateApproval,
  GATE_MODE_KINDS,
  GateDecisionError,
  initApproverKey,
  listGateApprovals,
  listScopedGrants,
  loadProjectGate,
  modeOf,
  onErrorOf,
  parseGateSettings,
  readGateEvents,
  revokeGateGrant,
  setFleetMode,
  setProjectMode,
  signFleetPolicy,
  type GateApprovalView,
  type GateMode,
  type GateSettings,
} from "../lib/gate-enforce.js";

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function requireFleet(): string {
  const fleet = fleetDir();
  if (!isFleetWorkspace(fleet)) fail(`No fleet workspace at ${fleet}. Run "awp gate init" first.`);
  return fleet;
}

/** Run a command body; the errors a person can act on become one line and exit code 1 */
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApproverKeyError || err instanceof GateDecisionError) fail(err.message);
    return fail((err as Error).message);
  }
}

/**
 * Read the approver's passphrase: typed at the terminal without echo, or the
 * first line of stdin with `--passphrase-stdin` (for a program that asked the
 * person itself). It is never taken from an argument or the environment,
 * where a session could read it.
 */
export async function readPassphrase(prompt: string, fromStdin: boolean): Promise<string> {
  if (fromStdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf-8").split(/\r?\n/)[0];
  }
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function")
    fail(
      "This needs the approver's passphrase, typed at a terminal. Run the command in your own terminal."
    );
  process.stderr.write(prompt);
  return new Promise<string>((done) => {
    let typed = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const onData = (chunk: Buffer): void => {
      for (const ch of chunk.toString("utf-8")) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stderr.write("\n");
          done(typed);
          return;
        }
        if (ch === "\u0003") {
          process.stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

interface PassphraseOption {
  passphraseStdin?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// awp gate key, awp gate sign
// ─────────────────────────────────────────────────────────────────────────────

/** awp gate key init — create the approver key; awp gate key rotate — replace it */
export async function gateKeyCommand(
  action: string | undefined,
  options: PassphraseOption & { json?: boolean }
): Promise<void> {
  const fleet = requireFleet();
  const paths = approvalPaths(fleet);
  if (action === undefined || action === "show") {
    const anchor = loadTrustAnchor(fleet);
    if (options.json) {
      console.log(JSON.stringify(anchor ?? null, null, 2));
      return;
    }
    if (!anchor) {
      console.log(
        existsSync(paths.key)
          ? `There is an approver key (${paths.key}), but the public key the gate trusts cannot be read.`
          : 'No approver key. Create one with "awp gate key init".'
      );
      return;
    }
    console.log(`Approver key: ${anchor.key.keyId} (created ${anchor.key.createdAt})`);
    console.log(`Trusted from: ${anchor.file} (${anchor.source})`);
    console.log(`Public key:   ${anchor.key.publicKey}`);
    return;
  }
  if (action !== "init" && action !== "rotate")
    fail(`Unknown action "${action}". Use: awp gate key [show|init|rotate]`);
  await run(async () => {
    let old: string | undefined;
    if (action === "rotate") {
      if (!existsSync(paths.key)) fail('There is no approver key yet. Run "awp gate key init".');
      if (options.passphraseStdin)
        fail("Rotating asks for two passphrases; run it in your own terminal.");
      old = await readPassphrase("Current passphrase: ", false);
    } else if (existsSync(paths.key)) {
      fail('There is an approver key already. Replace it with "awp gate key rotate".');
    }
    const first = await readPassphrase(
      `New passphrase (at least ${PASSPHRASE_MIN} characters): `,
      options.passphraseStdin === true
    );
    if (!options.passphraseStdin) {
      const again = await readPassphrase("Repeat it: ", false);
      if (again !== first) fail("The two passphrases differ. Nothing was changed.");
    }
    const key = await initApproverKey(fleet, first, { rotateFrom: old });
    console.log(`Approver key ${key.keyId} created and the policy signed with it.`);
    console.log(`  Private key, encrypted with the passphrase: ${paths.key}`);
    console.log(`  Public key the gate trusts:                 ${paths.trust}`);
    console.log(
      "The passphrase is stored nowhere. Without it nothing can be approved and no mode can be changed."
    );
    console.log(
      `For a key that a session cannot replace, copy ${paths.trust} to /etc/awp/gate-approver.json as root (see docs/GATE.md).`
    );
    if (action === "rotate")
      console.log("Approvals and grants signed with the old key are no longer accepted.");
  });
}

/** awp gate sign — sign gate/policy.json after an edit by hand */
export async function gateSignCommand(options: PassphraseOption): Promise<void> {
  const fleet = requireFleet();
  await run(async () => {
    const passphrase = await readPassphrase("Passphrase: ", options.passphraseStdin === true);
    const signed = await signFleetPolicy(fleet, passphrase);
    console.log(
      `Signed gate/policy.json (${signed.policySha256.slice(0, 16)}) with key ${signed.keyId}.`
    );
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// awp gate mode
// ─────────────────────────────────────────────────────────────────────────────

/** Mode per class and the kinds that differ from their class */
export function modeTable(
  settings: GateSettings,
  project?: ReturnType<typeof loadProjectGate>
): { class: string; mode: GateMode; onError: string; kinds: Record<string, GateMode> }[] {
  return Object.entries(GATE_MODE_KINDS).map(([cls, kinds]) => {
    const modes = kinds.map((kind) => [kind, modeOf(settings, cls, kind, project)] as const);
    const enforced = modes.filter(([, m]) => m === "enforce").length;
    const mode: GateMode = enforced === kinds.length ? "enforce" : "shadow";
    return {
      class: cls,
      mode,
      onError: onErrorOf(settings, cls),
      kinds: Object.fromEntries(modes.filter(([, m]) => m !== mode)),
    };
  });
}

/** awp gate mode [<class>[/<kind>] shadow|enforce] — show or set what is enforced */
export async function gateModeCommand(
  key: string | undefined,
  mode: string | undefined,
  options: PassphraseOption & { project?: string; json?: boolean }
): Promise<void> {
  const fleet = requireFleet();
  await run(async () => {
    if (mode !== undefined) {
      if (key === undefined) fail("Name a class: awp gate mode <class>[/<kind>] shadow|enforce");
      if (mode !== "shadow" && mode !== "enforce")
        fail(`Unknown mode "${mode}". Modes: shadow, enforce.`);
      if (options.project !== undefined) {
        await setProjectMode(fleet, options.project, key, mode);
        console.log(
          mode === "enforce"
            ? `${key} is enforced in ${resolve(options.project)}.`
            : `${resolve(options.project)} no longer enforces ${key} on its own; the fleet's mode applies.`
        );
        return;
      }
      const hasKey = existsSync(approvalPaths(fleet).key);
      const passphrase = hasKey
        ? await readPassphrase("Passphrase: ", options.passphraseStdin === true)
        : undefined;
      const { previous } = await setFleetMode(fleet, key, mode, { passphrase });
      console.log(`${key}: ${previous} -> ${mode}`);
      if (mode === "enforce") {
        console.log(
          `${GATE_TAMPER_CLASS} is enforced with it: sessions cannot change the gate or decide approvals.`
        );
        console.log(
          'It takes effect in projects whose hook was installed with "awp gate install --enforce"; see "awp gate status".'
        );
      }
      return;
    }
    const settings = parseGateSettings((await loadFleetPolicy(fleet)).policy);
    const project = options.project !== undefined ? loadProjectGate(options.project) : undefined;
    const table = modeTable(settings, project).filter(
      (row) => key === undefined || row.class === key.split("/")[0]
    );
    if (key !== undefined && table.length === 0)
      fail(`Unknown class "${key}". Classes: ${Object.keys(GATE_MODE_KINDS).join(", ")}.`);
    if (options.json) {
      console.log(JSON.stringify({ strategy: settings.strategy, classes: table }, null, 2));
      return;
    }
    for (const row of table) {
      const kinds = Object.entries(row.kinds)
        .map(([kind, m]) => `${kind}: ${m}`)
        .join(", ");
      console.log(
        `${row.class.padEnd(16)} ${row.mode.padEnd(8)} on error: ${row.onError}${kinds ? `   (${kinds})` : ""}`
      );
    }
    console.log(`Strategy for a call that needs approval: ${settings.strategy}`);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// awp gate approvals / approve / deny / revoke
// ─────────────────────────────────────────────────────────────────────────────

function age(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${Math.floor(minutes / (24 * 60))} d`;
}

export function approvalLine(a: GateApprovalView): string {
  const where = [a.args.repo ?? a.args.projectDir, a.args.gitBranch].filter(Boolean).join("@");
  const parts =
    a.args.parts && a.args.parts.length > 1 ? ` (+${a.args.parts.length - 1} more)` : "";
  return `${a.shortId}  ${a.status.padEnd(8)} ${age(a.ageMinutes).padStart(10)}  ${a.args.class}/${a.args.kind}  ${a.args.target ?? "-"}  ${where}  ${a.args.summary}${parts}`;
}

/** awp gate approvals — what sessions are waiting for, and what was decided */
export async function gateApprovalsCommand(options: {
  pending?: boolean;
  json?: boolean;
}): Promise<void> {
  const fleet = requireFleet();
  await run(async () => {
    const all = await listGateApprovals(fleet);
    const shown = options.pending ? all.filter((a) => a.status === "pending") : all.slice(-50);
    const grants = listScopedGrants(fleet, readGateEvents(fleet));
    if (options.json) {
      console.log(JSON.stringify({ approvals: shown, grants }, null, 2));
      return;
    }
    if (shown.length === 0)
      console.log(options.pending ? "Nothing is waiting for approval." : "No approvals yet.");
    for (const a of shown) {
      console.log(approvalLine(a));
      console.log(
        `    session ${a.args.session}  rule: ${a.args.policyReason || a.args.policyRule}  digest ${a.args.digest.slice(0, 12)}` +
          (a.status === "approved" && a.signature !== "valid"
            ? `  NOT SIGNED (${a.signature}): the gate ignores this decision`
            : "") +
          (a.decisionBy ? `  decided by ${a.decisionBy} via ${a.decidedVia ?? "?"}` : "")
      );
    }
    if (grants.length > 0) {
      console.log("");
      console.log("Grants in force:");
      for (const g of grants)
        console.log(
          `  ${g.grantId}  ${g.scope} ${g.scope === "repo" ? g.repoId : g.session}  ${g.class}/${g.kind}  ${g.target ?? "-"}  ${g.minutesLeft} min left  used ${g.uses}x${g.problem ? `  NOT ACCEPTED: ${g.problem}` : ""}`
        );
    }
    if (shown.some((a) => a.status === "pending"))
      console.log(
        "\nDecide with: awp gate approve <id> [--scope session|repo --minutes N]   or   awp gate deny <id>"
      );
  });
}

/** awp gate approve <id> — sign an approval for one call, a session or a repository */
export async function gateApproveCommand(
  id: string,
  options: PassphraseOption & { scope?: string; minutes?: string; note?: string; via?: string }
): Promise<void> {
  const fleet = requireFleet();
  await run(async () => {
    const scope = (options.scope ?? "once") as GrantScope;
    const minutes = options.minutes !== undefined ? Number(options.minutes) : undefined;
    if (scope === "once" && minutes !== undefined)
      fail("--minutes belongs to --scope session or --scope repo.");
    const pending = (await listGateApprovals(fleet)).filter((a) => a.status === "pending");
    const wanted = pending.find((a) => a.id === id || a.shortId === id || a.id.endsWith(id));
    if (wanted && !options.passphraseStdin) {
      console.error(approvalLine(wanted));
      console.error(
        scope === "once"
          ? "Approving lets this one call run once."
          : `Approving lets every ${wanted.args.class}/${wanted.args.kind} call on ${wanted.args.target ?? "(no target)"} run for ${minutes} minutes in ${scope === "repo" ? `the repository ${wanted.args.repoId}` : `session ${wanted.args.session}`}.`
      );
    }
    const passphrase = await readPassphrase("Passphrase: ", options.passphraseStdin === true);
    const { approval, grant } = await decideGateApproval(fleet, id, {
      status: "approved",
      scope,
      minutes,
      passphrase,
      note: options.note,
      decidedVia: options.via ?? "cli",
    });
    console.log(
      scope === "once"
        ? `Approved ${approval.id.replace(/^approval:/, "")}: the session's next identical call runs, once, until ${grant?.notAfter}.`
        : `Approved ${approval.id.replace(/^approval:/, "")} as grant ${grant?.grantId} (${scope}) until ${grant?.notAfter}. Take it back with: awp gate revoke ${grant?.grantId}`
    );
  });
}

/** awp gate deny <id> */
export async function gateDenyCommand(
  id: string,
  options: { reason?: string; via?: string }
): Promise<void> {
  const fleet = requireFleet();
  await run(async () => {
    const { approval } = await decideGateApproval(fleet, id, {
      status: "denied",
      note: options.reason,
      decidedVia: options.via ?? "cli",
    });
    console.log(`Denied ${approval.id.replace(/^approval:/, "")}.`);
  });
}

/** awp gate revoke <grant-id> */
export async function gateRevokeCommand(grantId: string): Promise<void> {
  const fleet = requireFleet();
  await run(async () => {
    const grant = await revokeGateGrant(fleet, grantId);
    console.log(`Revoked ${grant.grantId}: calls it covered need approval again.`);
  });
}

/** What `status` shows of the trust in the approver key and the policy */
export async function trustStatus(fleet: string): Promise<{
  key: { keyId: string; source: string; file: string } | null;
  keyFile: boolean;
  policySignature: string;
}> {
  const anchor = loadTrustAnchor(fleet);
  const keyFile = existsSync(approvalPaths(fleet).key);
  let policySignature = "not signed (no approver key)";
  if (anchor || keyFile) {
    try {
      policySignature =
        policySignatureProblem(fleet, (await loadFleetPolicy(fleet)).policy, anchor) ?? "valid";
    } catch (err) {
      policySignature = (err as Error).message;
    }
  }
  return {
    key: anchor ? { keyId: anchor.key.keyId, source: anchor.source, file: anchor.file } : null,
    keyFile,
    policySignature,
  };
}
