import type { ReputationSignal } from "@agent-workspace/core";
import { withWorkspaceStore } from "@agent-workspace/store";
import { requireWorkspaceRoot } from "../lib/cli-utils.js";
import {
  validateSlug,
  loadProfile,
  listProfiles,
  computeDecayedScore,
} from "../lib/reputation.js";
import { getAgentDid } from "../lib/artifact.js";

/**
 * awp reputation query [slug]
 */
export async function reputationQueryCommand(
  slug: string | undefined,
  options: { dimension?: string; domain?: string; raw?: boolean }
): Promise<void> {
  const root = await requireWorkspaceRoot();

  // If no slug, list all profiles
  if (!slug) {
    return reputationListCommand();
  }

  let profile;
  try {
    profile = await loadProfile(root, slug);
  } catch {
    console.error(`Reputation profile not found: ${slug}`);
    process.exit(1);
  }

  const fm = profile.frontmatter;
  const now = new Date();

  console.log(`${fm.agentName} (${fm.agentDid})`);
  console.log(`Profile: ${fm.id}`);
  console.log(`Last updated: ${fm.lastUpdated}`);
  console.log(`Signals: ${fm.signals.length}`);
  console.log("");

  // Standard dimensions
  const dims = fm.dimensions || {};
  const dimEntries = Object.entries(dims);

  if (options.dimension) {
    const dim = dims[options.dimension];
    if (!dim) {
      console.log(`No data for dimension: ${options.dimension}`);
      return;
    }
    const score = options.raw ? dim.score : computeDecayedScore(dim, now);
    console.log(`${options.dimension}:`);
    console.log(`  Score:      ${score}`);
    console.log(`  Confidence: ${dim.confidence}`);
    console.log(`  Samples:    ${dim.sampleSize}`);
    console.log(`  Last:       ${dim.lastSignal}`);
    return;
  }

  if (options.domain) {
    const domainScores = fm.domainCompetence || {};
    const dom = domainScores[options.domain];
    if (!dom) {
      console.log(`No data for domain: ${options.domain}`);
      return;
    }
    const score = options.raw ? dom.score : computeDecayedScore(dom, now);
    console.log(`Domain: ${options.domain}`);
    console.log(`  Score:      ${score}`);
    console.log(`  Confidence: ${dom.confidence}`);
    console.log(`  Samples:    ${dom.sampleSize}`);
    console.log(`  Last:       ${dom.lastSignal}`);
    return;
  }

  // Show all dimensions
  if (dimEntries.length > 0) {
    console.log("Dimensions");
    console.log("----------");
    const header = "  DIMENSION            SCORE   CONF    SAMPLES";
    console.log(header);
    for (const [name, dim] of dimEntries) {
      const score = options.raw ? dim.score : computeDecayedScore(dim, now);
      console.log(
        `  ${name.padEnd(20)} ${score.toFixed(3).padStart(5)}   ${dim.confidence.toFixed(2).padStart(5)}   ${String(dim.sampleSize).padStart(5)}`
      );
    }
    console.log("");
  }

  // Show domain competence
  const domains = fm.domainCompetence || {};
  const domainEntries = Object.entries(domains);
  if (domainEntries.length > 0) {
    console.log("Domain Competence");
    console.log("-----------------");
    const header = "  DOMAIN               SCORE   CONF    SAMPLES";
    console.log(header);
    for (const [name, dim] of domainEntries) {
      const score = options.raw ? dim.score : computeDecayedScore(dim, now);
      console.log(
        `  ${name.padEnd(20)} ${score.toFixed(3).padStart(5)}   ${dim.confidence.toFixed(2).padStart(5)}   ${String(dim.sampleSize).padStart(5)}`
      );
    }
  }
}

/**
 * awp reputation signal <slug>
 */
export async function reputationSignalCommand(
  slug: string,
  options: {
    dimension: string;
    score: string;
    domain?: string;
    evidence?: string;
    message?: string;
    agentDid?: string;
    agentName?: string;
  }
): Promise<void> {
  const root = await requireWorkspaceRoot();

  if (!validateSlug(slug)) {
    console.error(`Invalid slug: ${slug} (must be lowercase alphanumeric + hyphens)`);
    process.exit(1);
  }

  const scoreNum = parseFloat(options.score);
  if (isNaN(scoreNum) || scoreNum < 0 || scoreNum > 1) {
    console.error("Score must be a number between 0 and 1.");
    process.exit(1);
  }

  const sourceDid = await getAgentDid(root);
  const now = new Date();
  const timestamp = now.toISOString();

  const signal: ReputationSignal = {
    source: sourceDid,
    dimension: options.dimension,
    score: scoreNum,
    timestamp,
  };
  if (options.domain) signal.domain = options.domain;
  if (options.evidence) signal.evidence = options.evidence;
  if (options.message) signal.message = options.message;

  const outcome = await withWorkspaceStore(
    root,
    async (store) => {
      const existing = await store.reputation.get(slug);
      if (!existing && (!options.agentDid || !options.agentName)) {
        return { missingMetadata: true as const };
      }
      const updated = await store.reputation.addSignal(slug, signal, {
        agentDid: options.agentDid,
        agentName: options.agentName,
        now,
      });
      return { missingMetadata: false as const, isNew: !existing, record: updated };
    },
    { mutate: true, sections: ["reputation"] }
  );

  if (outcome.missingMetadata) {
    console.error("First signal for this agent — --agent-did and --agent-name are required.");
    process.exit(1);
  }

  if (outcome.isNew) {
    console.log(`Created reputation/${slug}.md — ${options.dimension}: ${scoreNum}`);
    return;
  }

  const pfm = outcome.record.frontmatter;
  const sampleSize =
    pfm.dimensions?.[options.dimension]?.sampleSize ??
    (options.domain ? pfm.domainCompetence?.[options.domain]?.sampleSize : undefined);
  console.log(
    `Updated reputation/${slug}.md — ${options.dimension}${options.domain ? `:${options.domain}` : ""}: ${scoreNum} (sample ${sampleSize})`
  );
}

/**
 * awp reputation list
 */
export async function reputationListCommand(): Promise<void> {
  const root = await requireWorkspaceRoot();

  const profiles = await listProfiles(root);

  if (profiles.length === 0) {
    console.log("No reputation profiles found.");
    return;
  }

  const header = "SLUG                 AGENT                SIGNALS  DIMS     TOP SCORE";
  console.log(header);
  console.log("-".repeat(header.length));

  for (const p of profiles) {
    const fm = p.frontmatter;
    const slug = fm.id.replace("reputation:", "");
    const dims =
      Object.keys(fm.dimensions || {}).length + Object.keys(fm.domainCompetence || {}).length;

    // Find highest score
    let topScore = "—";
    let topName = "";
    for (const [name, dim] of Object.entries(fm.dimensions || {})) {
      if (!topName || dim.score > parseFloat(topScore)) {
        topScore = dim.score.toFixed(2);
        topName = name;
      }
    }
    for (const [name, dim] of Object.entries(fm.domainCompetence || {})) {
      if (!topName || dim.score > parseFloat(topScore || "0")) {
        topScore = dim.score.toFixed(2);
        topName = name;
      }
    }

    const topDisplay = topName ? `${topScore} (${topName})` : "—";

    console.log(
      `${slug.padEnd(20)} ${fm.agentName.padEnd(20)} ${String(fm.signals.length).padStart(7)}  ${String(dims).padStart(4)}     ${topDisplay}`
    );
  }
}
