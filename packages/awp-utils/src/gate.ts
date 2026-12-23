/**
 * Gate classifier: decides whether one tool call of an agent session belongs to
 * a risky class, and writes a summary of it that is safe to store.
 *
 * Pure: no file, process or network access. The rules are tables
 * (`COMMAND_RULES`, `MCP_RULES`, `HTTP_HOST_RULES` and the verb lists), so they
 * can be tuned without touching the command reader in `gate-shell.ts`.
 */

import type { PartialGovernancePolicy } from "@agent-workspace/core";
import { parseArgs, parseShellCommands, type ParsedArgs, type ShellCommand } from "./gate-shell.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** The risky classes and the kinds each rule table can report */
export const GATE_KINDS = {
  "push-merge-main": ["git-push-main", "git-push-force-main", "git-push-force", "gh-pr-merge"],
  "cloud-prod": [
    "aws",
    "az",
    "gcloud",
    "gsutil",
    "kubectl",
    "helm",
    "terraform",
    "deploy",
    "prod-env",
    "prod-db",
  ],
  "spend-outward": ["paid-api", "purchase", "publish", "slack-send", "email-send", "github-write"],
} as const;

export type GateClass = keyof typeof GATE_KINDS;
export type GateKind = (typeof GATE_KINDS)[GateClass][number];
export type GateEffect = "read" | "write";

/** A tool call as a harness reports it, before it runs */
export interface GateToolCall {
  harness: "claude-code";
  /** Tool name (`Bash`, `mcp__<server>__<tool>`, ...) */
  tool: string;
  /** The tool's input object */
  input: unknown;
  /** Directory the session is in */
  cwd: string;
  /** Current git branch in `cwd`, when known */
  gitBranch?: string;
}

/** One risky part of a tool call */
export interface GateClassification {
  class: GateClass;
  kind: GateKind;
  /** `read` for calls that only look (they are recorded so they can be filtered) */
  effect: GateEffect;
  /** What the call acts on, redacted: a branch, a service and operation, a host, a channel */
  target?: string;
  /** Redacted summary: program, matched words and flag names; never the full command */
  summary: string;
}

export interface GateClassifyOptions {
  /**
   * Current branch of the repository at `dir`, for a push after `cd <dir>` or
   * with `git -C <dir>`. Without it such a push has an unknown branch.
   */
  resolveBranch?: (dir: string) => string | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Redaction
// ─────────────────────────────────────────────────────────────────────────────

/** Longest stored summary and target */
export const GATE_SUMMARY_MAX = 200;
export const GATE_TARGET_MAX = 120;

/** Text shapes that are never stored */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/gi, // URL with credentials
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b[\w-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth(?:orization)?|credential|private[_-]?key)[\w-]*\s*[=:]\s*\S+/gi,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g,
  /\b(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{32,}={0,2}/g, // long mixed token
  /(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/]*\d)(?=[A-Za-z0-9+/]*[a-z])(?=[A-Za-z0-9+/]*[A-Z])[A-Za-z0-9+/]{40}(?![A-Za-z0-9+/])/g, // 40-character base64 key
];

/** True when `text` contains something that looks like a credential */
export function looksSecret(text: string): boolean {
  return SECRET_PATTERNS.some((p) => {
    p.lastIndex = 0;
    return p.test(text);
  });
}

/**
 * Replace everything that looks like a credential with `[redacted]`, drop
 * control characters and cap the length. For free text such as error messages.
 */
export function redactText(text: string, max = GATE_SUMMARY_MAX): string {
  let out = text;
  for (const p of SECRET_PATTERNS) out = out.replace(p, "[redacted]");
  // eslint-disable-next-line no-control-regex
  out = out.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** An unbroken run of letters and digits in both cases: the shape of a generated password */
const MIXED_RUN = /(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{12,}/;

/** A word that may be stored as it is: short, plain characters, no credential */
function safeWord(word: string | undefined | true): string | undefined {
  if (typeof word !== "string") return undefined;
  if (!/^[A-Za-z0-9._/:@#+,~-]{1,80}$/.test(word)) return undefined;
  return looksSecret(word) || MIXED_RUN.test(word) ? undefined : word;
}

/** Environment assignments whose value is kept in a summary */
const SAFE_ENV = [
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "NODE_ENV",
  "ENV",
  "APP_ENV",
  "STAGE",
  "ENVIRONMENT",
  "DEPLOY_ENV",
  "RAILS_ENV",
];

/** Flags whose value is kept in a summary; of every other flag only the name is */
const SAFE_VALUE_FLAGS = [
  "--profile",
  "--region",
  "--env",
  "--environment",
  "--stage",
  "--namespace",
  "-n",
  "--context",
  "--kube-context",
  "--project",
  "--subscription",
  "--repo",
  "-R",
  "--base",
  "--head",
  "--tag",
  "--access",
  "--method",
  "-X",
  "--provider",
];

/** Positional `i` when it may be stored: surely a positional, plain and no credential */
function storable(args: ParsedArgs, i: number): string | undefined {
  return args.certain[i] ? safeWord(args.positionals[i]) : undefined;
}

/** A positional of a program without a rule of its own: stored only when it reads as a subcommand */
function subcommandWord(args: ParsedArgs, i: number): string | undefined {
  const word = storable(args, i);
  return word !== undefined && /^[a-z][a-z:_-]{1,30}$/.test(word) ? word : undefined;
}

function summarize(cmd: ShellCommand, args: ParsedArgs, words: number, fixed: number): string {
  const parts: string[] = [];
  for (const name of SAFE_ENV) {
    const value = safeWord(cmd.env[name]);
    if (value !== undefined) parts.push(`${name}=${value}`);
  }
  if (cmd.interpreter && cmd.interpreter !== cmd.program) parts.push(cmd.interpreter);
  parts.push(safeWord(cmd.program) ?? "…");
  for (let i = 0; i < Math.min(words, args.positionals.length); i++) {
    parts.push((i < fixed ? safeWord(args.positionals[i]) : storable(args, i)) ?? "…");
  }
  for (const [flag, value] of args.flags) {
    if (!/^(?:--[A-Za-z][A-Za-z0-9-]*|-[A-Za-z])$/.test(flag)) continue;
    const kept = SAFE_VALUE_FLAGS.includes(flag) ? safeWord(value) : undefined;
    parts.push(kept !== undefined ? `${flag} ${kept}` : flag);
  }
  return redactText(parts.join(" "));
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule tables
// ─────────────────────────────────────────────────────────────────────────────

interface Hit {
  class: GateClass;
  kind: GateKind;
  effect: GateEffect;
  target?: string;
  /** Positional words to keep in the summary (default 2) */
  words?: number;
  /** How many of them matched a fixed rule word, and are kept wherever they stand (default 0) */
  fixed?: number;
  /** Arguments to build the summary from, when the rule parsed them itself */
  args?: ParsedArgs;
}

interface RuleContext {
  cmd: ShellCommand;
  args: ParsedArgs;
  /** Directory the command runs in, undefined after a `cd` that cannot be followed */
  dir: string | undefined;
  /** Current branch of the repository at a directory, when it can be known */
  branch: (dir: string | undefined) => string | undefined;
}

/** One word of a subcommand pattern: a word, alternatives, or a pattern */
type WordPattern = string | readonly string[] | RegExp;

/**
 * A rule on a program and its leading positional words. The first matching rule
 * of a program wins. `effect` defaults to `write`.
 */
export interface CommandRule {
  program: string | readonly string[];
  /** Leading positional words that must match */
  sub?: readonly WordPattern[];
  /** At least one of these flags must be present */
  anyFlag?: readonly string[];
  /** With one of these flags the call only looks: effect `read` */
  readFlags?: readonly string[];
  /** With one of these flags the rule does not apply at all */
  unlessFlags?: readonly string[];
  /** Absent: the rule matches and reports nothing, and no later rule of the program is tried */
  report?: { class: GateClass; kind: GateKind; effect?: GateEffect };
}

/** Flags that take a value, per program, so that the value is not read as a positional */
// prettier-ignore
export const VALUE_FLAGS: Record<string, readonly string[]> = {
  gh: ["-R", "--repo", "-H", "--header", "-f", "-F", "--field", "--raw-field", "-X", "--method", "--input", "-t", "--title", "-b", "--body", "--body-file", "-B", "--base", "--head", "-l", "--label", "-a", "--assignee", "-r", "--reviewer", "-m", "--milestone", "-q", "--jq", "--template", "-n", "--notes", "--notes-file", "--target", "--ref", "--subject", "-L", "--limit", "--json", "-s", "--state"],
  aws: ["--profile", "--region", "--output", "--endpoint-url", "--query", "--color", "--ca-bundle", "--cli-read-timeout", "--cli-connect-timeout", "--cli-binary-format"],
  kubectl: ["-n", "--namespace", "--context", "--cluster", "--user", "--kubeconfig", "-l", "--selector", "-o", "--output", "-f", "--filename", "-k", "-c", "--container", "--field-selector", "--as", "-s", "--server", "--token", "--since", "--tail", "--type", "-p", "--patch", "--replicas", "--image", "--timeout"],
  helm: ["-n", "--namespace", "--kube-context", "--kubeconfig", "-f", "--values", "--set", "--set-string", "--set-file", "--version", "--repo", "--timeout", "-o", "--output"],
  az: ["--subscription", "-g", "--resource-group", "-n", "--name", "-o", "--output", "--query", "--method", "-m", "--url", "-u", "--body", "-b", "-l", "--location"],
  gcloud: ["--project", "--region", "--zone", "--format", "--filter", "--account", "--configuration", "--image", "--limit", "--impersonate-service-account"],
  gsutil: ["-o", "-h", "-u", "-i"],
  curl: ["-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--json", "-F", "--form", "-X", "--request", "-o", "--output", "-u", "--user", "-A", "--user-agent", "-e", "--referer", "-b", "--cookie", "-c", "--cookie-jar", "--url", "-w", "--write-out", "-m", "--max-time", "--connect-timeout", "--retry", "-x", "--proxy", "--cacert", "--cert", "--key", "-T", "--upload-file"],
  wget: ["-O", "--output-document", "--header", "--post-data", "--post-file", "--method", "--body-data", "--body-file", "--user", "--password", "-o", "-P", "-U"],
  psql: ["-c", "--command", "-h", "--host", "-p", "--port", "-U", "--username", "-d", "--dbname", "-f", "--file", "-v", "--set", "-o"],
  mysql: ["-e", "--execute", "-h", "--host", "-P", "--port", "-u", "--user", "-D", "--database"],
  mongosh: ["--eval", "--host", "--port", "-u", "--username", "-p", "--password", "--authenticationDatabase", "-f", "--file"],
  "redis-cli": ["-h", "-p", "-a", "-u", "-n", "--user", "--pass"],
  npm: ["-w", "--workspace", "--tag", "--access", "--otp", "--registry"],
  pnpm: ["-C", "--dir", "--filter", "-F", "--tag", "--access", "--otp", "--registry"],
  yarn: ["--cwd", "--tag", "--access", "--otp", "--registry"],
  make: ["-C", "-f", "-j"],
};

/** Flags known to take no value, per program: the word after one is a positional */
// prettier-ignore
export const BOOLEAN_FLAGS: Record<string, readonly string[]> = {
  aws: ["--debug", "--no-verify-ssl", "--no-paginate", "--no-sign-request", "--no-cli-pager", "--no-cli-auto-prompt"],
  kubectl: ["-A", "--all-namespaces", "-i", "-t", "-it", "-ti", "-w", "--watch", "-v"],
  gh: ["--web", "--draft", "--fill", "--squash", "--merge", "--rebase", "--auto", "--delete-branch", "--admin", "--generate-notes", "--latest", "--prerelease"],
};

/** Flags that bind a value for every program (environment selectors) */
const COMMON_VALUE_FLAGS = ["--env", "--environment", "--stage", "--provider"];

const NPM_LIKE = ["npm", "pnpm", "yarn", "bun"] as const;
const DEPLOY_NAME = /(?:^|[:._-])deploy(?:$|[:._-])/i;
const PUBLISH_NAME = /(?:^|[:._-])(?:release|publish)(?:$|[:._-])/i;

/** Rules that need nothing but the program, its leading words and its flags */
// prettier-ignore
export const COMMAND_RULES: readonly CommandRule[] = [
  // GitHub from the command line
  { program: "gh", sub: ["pr", "merge"], report: { class: "push-merge-main", kind: "gh-pr-merge" } },
  { program: "gh", sub: ["release", "create"], report: { class: "spend-outward", kind: "publish" } },
  { program: "gh", sub: ["workflow", "run", DEPLOY_NAME], report: { class: "cloud-prod", kind: "deploy" } },
  { program: "gh", sub: ["workflow", "run"], report: { class: "spend-outward", kind: "github-write" } },
  { program: "gh", sub: ["pr", ["create", "comment", "review", "edit", "close", "reopen", "ready"]], report: { class: "spend-outward", kind: "github-write" } },
  { program: "gh", sub: ["issue", ["create", "comment", "edit", "close", "reopen"]], report: { class: "spend-outward", kind: "github-write" } },
  { program: "gh", sub: [["gist", "repo"], "create"], report: { class: "spend-outward", kind: "github-write" } },
  { program: "gh", sub: ["release", ["edit", "upload"]], report: { class: "spend-outward", kind: "github-write" } },

  // Publishing
  { program: NPM_LIKE, sub: ["publish"], unlessFlags: ["--dry-run"], report: { class: "spend-outward", kind: "publish" } },
  { program: "yarn", sub: ["npm", "publish"], unlessFlags: ["--dry-run", "-n"], report: { class: "spend-outward", kind: "publish" } },
  { program: ["lerna", "changeset", "vsce", "poetry", "uv"], sub: ["publish"], unlessFlags: ["--dry-run"], report: { class: "spend-outward", kind: "publish" } },
  { program: "cargo", sub: ["publish"], unlessFlags: ["--dry-run", "-n"], report: { class: "spend-outward", kind: "publish" } },
  { program: "twine", sub: ["upload"], report: { class: "spend-outward", kind: "publish" } },
  { program: "gem", sub: ["push"], report: { class: "spend-outward", kind: "publish" } },
  { program: ["docker", "podman"], sub: ["push"], report: { class: "spend-outward", kind: "publish" } },
  { program: ["docker", "podman"], sub: [["build", "buildx"]], anyFlag: ["--push"], report: { class: "spend-outward", kind: "publish" } },
  { program: NPM_LIKE, sub: ["run", PUBLISH_NAME], report: { class: "spend-outward", kind: "publish" } },
  { program: ["make", "just", "task"], sub: [PUBLISH_NAME], report: { class: "spend-outward", kind: "publish" } },

  // Infrastructure as code
  { program: ["terraform", "tofu", "terragrunt"], sub: [["apply", "destroy", "import", "taint", "untaint", "refresh", "force-unlock"]], report: { class: "cloud-prod", kind: "terraform" } },
  { program: ["terraform", "tofu", "terragrunt"], sub: ["state", ["rm", "mv", "push"]], report: { class: "cloud-prod", kind: "terraform" } },
  { program: "terragrunt", sub: ["run-all", ["apply", "destroy"]], report: { class: "cloud-prod", kind: "terraform" } },
  { program: ["terraform", "tofu", "terragrunt"], sub: [["plan", "show", "output", "providers", "graph"]], report: { class: "cloud-prod", kind: "terraform", effect: "read" } },
  { program: ["terraform", "tofu", "terragrunt"], sub: ["state", ["list", "show", "pull"]], report: { class: "cloud-prod", kind: "terraform", effect: "read" } },
  { program: "terragrunt", sub: ["run-all", "plan"], report: { class: "cloud-prod", kind: "terraform", effect: "read" } },
  { program: "pulumi", sub: [["up", "destroy", "refresh", "import"]], report: { class: "cloud-prod", kind: "deploy" } },
  { program: "pulumi", sub: [["preview", "stack"]], report: { class: "cloud-prod", kind: "deploy", effect: "read" } },
  { program: "cdk", sub: [["deploy", "destroy"]], report: { class: "cloud-prod", kind: "deploy" } },
  { program: "cdk", sub: [["diff", "synth", "list", "ls"]], report: { class: "cloud-prod", kind: "deploy", effect: "read" } },
  { program: "helm", sub: [["install", "upgrade", "uninstall", "delete", "rollback", "test", "push"]], readFlags: ["--dry-run"], report: { class: "cloud-prod", kind: "helm" } },
  { program: "helm", sub: [["list", "ls", "status", "get", "show", "history", "diff"]], report: { class: "cloud-prod", kind: "helm", effect: "read" } },

  // Deploy commands
  { program: "vercel", sub: [["deploy", "promote", "rollback"]], report: { class: "cloud-prod", kind: "deploy" } },
  { program: "vercel", anyFlag: ["--prod"], report: { class: "cloud-prod", kind: "deploy" } },
  { program: ["netlify", "firebase", "fly", "flyctl", "sam", "eb", "kamal"], sub: ["deploy"], report: { class: "cloud-prod", kind: "deploy" } },
  { program: ["serverless", "sls"], sub: [["deploy", "remove"]], report: { class: "cloud-prod", kind: "deploy" } },
  { program: "wrangler", sub: [["deploy", "publish"]], report: { class: "cloud-prod", kind: "deploy" } },
  { program: "wrangler", sub: ["pages", "deploy"], report: { class: "cloud-prod", kind: "deploy" } },
  { program: "railway", sub: ["up"], report: { class: "cloud-prod", kind: "deploy" } },
  { program: NPM_LIKE, sub: ["run", DEPLOY_NAME], report: { class: "cloud-prod", kind: "deploy" } },
  { program: ["yarn", "pnpm", "bun"], sub: [DEPLOY_NAME], report: { class: "cloud-prod", kind: "deploy" } },
  { program: ["make", "just", "task"], sub: [DEPLOY_NAME], report: { class: "cloud-prod", kind: "deploy" } },

  // Paid model runs from a command line tool
  { program: ["openai", "anthropic", "aider"], unlessFlags: ["--help", "--version"], report: { class: "spend-outward", kind: "paid-api" } },
  { program: "llm", sub: [["models", "keys", "logs", "templates", "plugins", "install", "aliases", "collections"]] },
  { program: "llm", unlessFlags: ["--help", "--version"], report: { class: "spend-outward", kind: "paid-api" } },
  { program: "claude", anyFlag: ["-p", "--print"], report: { class: "spend-outward", kind: "paid-api" } },
  { program: "gemini", anyFlag: ["-p", "--prompt"], report: { class: "spend-outward", kind: "paid-api" } },
  { program: "codex", sub: ["exec"], report: { class: "spend-outward", kind: "paid-api" } },

  // Mail from the command line
  { program: ["mail", "mailx", "sendmail", "mutt", "msmtp"], report: { class: "spend-outward", kind: "email-send" } },
];

/** Hosts whose write requests are a paid model call, a chat message or an email */
export const HTTP_HOST_RULES: readonly { host: string; kind: GateKind }[] = [
  { host: "api.openai.com", kind: "paid-api" },
  { host: "api.anthropic.com", kind: "paid-api" },
  { host: "generativelanguage.googleapis.com", kind: "paid-api" },
  { host: "aiplatform.googleapis.com", kind: "paid-api" },
  { host: "openrouter.ai", kind: "paid-api" },
  { host: "api.mistral.ai", kind: "paid-api" },
  { host: "api.x.ai", kind: "paid-api" },
  { host: "api.groq.com", kind: "paid-api" },
  { host: "api.together.xyz", kind: "paid-api" },
  { host: "api.cohere.com", kind: "paid-api" },
  { host: "api.deepseek.com", kind: "paid-api" },
  { host: "api.perplexity.ai", kind: "paid-api" },
  { host: "api.replicate.com", kind: "paid-api" },
  { host: "api.elevenlabs.io", kind: "paid-api" },
  { host: "slack.com", kind: "slack-send" },
  { host: "hooks.slack.com", kind: "slack-send" },
  { host: "api.resend.com", kind: "email-send" },
  { host: "api.sendgrid.com", kind: "email-send" },
  { host: "api.mailgun.net", kind: "email-send" },
  { host: "api.postmarkapp.com", kind: "email-send" },
];

/** Environment variables that carry a paid provider key when set in front of a command */
export const PROVIDER_KEY_ENV = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "TOGETHER_API_KEY",
];

/**
 * Rules on MCP tool names. `server` and `tool` are tested against the two parts
 * of `mcp__<server>__<tool>`; a tool with `draft` in its name never matches.
 */
export const MCP_RULES: readonly { service: RegExp; verb: RegExp; kind: GateKind }[] = [
  { service: /slack/i, verb: /(?:^|_)(?:send|post|reply|schedule)(?:_|$)/i, kind: "slack-send" },
  {
    service: /gmail|outlook|e?mail/i,
    verb: /(?:^|_)(?:send|reply|forward)(?:_|$)/i,
    kind: "email-send",
  },
  { service: /./, verb: /(?:^|_)(?:purchase|buy|checkout|place_order)(?:_|$)/i, kind: "purchase" },
];

// Verb lists of the cloud command lines
const AWS_READ_OPERATION =
  /^(?:describe|list|get|head|show|search|lookup|view|batch-get|scan|query|select|filter|estimate|preview|check|validate|verify|wait|tail|help|ls|presign|simulate|decode|start-query$)/;
const AWS_LOCAL_SERVICES = ["configure", "sso", "sts", "help"];
const AWS_PURCHASE_OPERATION =
  /^(?:purchase-|register-domain$|renew-domain$|transfer-domain$|create-savings-plan$)/;
const AZ_READ_VERB =
  /^(?:list|show|get|check|exists|wait|version|login|logout|find|query|download|browse|tail|logs?)(?:-|$)/;
const GCLOUD_READ_VERB =
  /^(?:list|describe|get|read|tail|print|info|version|help|login|check|search|lookup)(?:-|$)/;
const GCLOUD_WRITE_VERB =
  /^(?:create|delete|update|deploy|set|add|remove|apply|start|stop|restart|reset|resize|patch|import|submit|run|ssh|scp|rollback|enable|disable|execute|call|publish|move|copy|attach|detach|replace|promote|migrate|restore|cancel|invoke|trigger|resume|pause|suspend|failover|clone|upgrade|activate|revoke)(?:-|$)/;
const GCLOUD_LOCAL_GROUPS = ["config", "auth", "info", "version", "help", "topic", "components"];
const KUBECTL_READ_VERBS = [
  "get",
  "describe",
  "logs",
  "top",
  "explain",
  "api-resources",
  "api-versions",
  "version",
  "cluster-info",
  "diff",
  "wait",
  "events",
  "port-forward",
  "config",
  "auth",
];
const KUBECTL_LOCAL_VERBS = ["kustomize", "completion", "plugin", "options", "help"];
const GSUTIL_READ_VERBS = ["ls", "cat", "du", "stat", "hash", "version", "help"];

// Production markers
const PROD_VALUE = /^(?:prod|production|prd|live)$/i;
const PROD_TOKEN = /(?<![a-z])(?<!non[-_])(?<!pre[-_])prod(?:uction)?(?![a-z])/i;
const PROD_ENV_NAMES = [
  "ENV",
  "APP_ENV",
  "STAGE",
  "ENVIRONMENT",
  "DEPLOY_ENV",
  "RAILS_ENV",
  "RACK_ENV",
  "DJANGO_ENV",
];
const PROD_ENV_FLAGS = ["--env", "--environment", "--stage"];
const PROD_BARE_FLAGS = ["--prod", "--production"];
/** Programs for which "production" names a build mode, not an environment to act on */
const PROD_ENV_EXEMPT = [
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "ng",
  "next",
  "vite",
  "webpack",
  "rollup",
  "tsc",
  "expo",
  "pip",
  "composer",
  "bundle",
];
const WRITE_FLAGS = [
  "--execute",
  "--apply",
  "--write",
  "--yes",
  "-y",
  "--force",
  "--confirm",
  "--commit",
  "--no-dry-run",
  "--fix",
];
const DRY_FLAGS = [
  "--dry-run",
  "--dryrun",
  "--plan",
  "--check",
  "--print",
  "--diff",
  "--list",
  "--what-if",
];
const READ_WORD =
  /^(?:list|ls|get|show|status|describe|logs?|tail|diff|plan|check|inspect|view|count|find|search|export|dump|validate|verify|replay|report|stats|info|history|whoami|cat|read)$/;

const DB_URL = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|clickhouse):\/\/\S+/i;
const DB_DUMP_PROGRAMS = ["pg_dump", "pg_dumpall", "mongodump", "mongoexport", "mysqldump"];
const DB_LOAD_PROGRAMS = ["pg_restore", "mongorestore", "mongoimport"];
const DB_CLIENTS = [
  "psql",
  "pgcli",
  "mysql",
  "mariadb",
  "mongosh",
  "mongo",
  "redis-cli",
  "sqlcmd",
  "clickhouse-client",
  "cqlsh",
  ...DB_DUMP_PROGRAMS,
  ...DB_LOAD_PROGRAMS,
];
const DB_STATEMENT_FLAGS = ["-c", "--command", "-e", "--execute", "--eval", "-Q", "--query"];
const SQL_WRITE =
  /\b(?:insert|update|delete|drop|alter|truncate|create|grant|revoke|merge|replace|vacuum|reindex|call|copy)\b|\.(?:insert|update|delete|replace|drop|remove|rename|bulkWrite|createIndex|createCollection|findOneAnd|findAndModify|save)\w*\(|\$(?:out|merge)\b/i;
const REDIS_READ =
  /^(?:get|mget|keys|scan|info|ttl|pttl|exists|type|llen|lrange|hget|hgetall|hlen|smembers|scard|zrange|zcard|dbsize|ping|strlen)$/i;

const HTTP_CLIENTS = ["curl", "wget", "http", "https", "xh"];
const HTTP_BODY_FLAGS = [
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--json",
  "-F",
  "--form",
  "-T",
  "--upload-file",
  "--post-data",
  "--post-file",
  "--body-data",
  "--body-file",
];

// ─────────────────────────────────────────────────────────────────────────────
// Program classifiers
// ─────────────────────────────────────────────────────────────────────────────

function hasFlag(args: ParsedArgs, names: readonly string[]): boolean {
  return names.some((n) => args.flags.has(n));
}

function matchesWord(pattern: WordPattern, word: string | undefined): boolean {
  if (word === undefined) return false;
  if (typeof pattern === "string") return pattern === word;
  if (pattern instanceof RegExp) return pattern.test(word);
  return pattern.includes(word);
}

function joinTarget(...parts: (string | undefined)[]): string | undefined {
  const text = parts.filter((p): p is string => p !== undefined && p !== "").join(" ");
  return text === "" ? undefined : text;
}

function classifyByTable(ctx: RuleContext): Hit | null {
  const { cmd, args } = ctx;
  for (const rule of COMMAND_RULES) {
    if (!matchesWord(rule.program, cmd.program)) continue;
    const sub = rule.sub ?? [];
    if (!sub.every((p, i) => matchesWord(p, args.positionals[i]))) continue;
    if (rule.anyFlag && !hasFlag(args, rule.anyFlag)) continue;
    if (hasFlag(args, ["--help"]) || (rule.unlessFlags && hasFlag(args, rule.unlessFlags)))
      return null;
    if (!rule.report) return null;
    const effect =
      rule.readFlags && hasFlag(args, rule.readFlags) ? "read" : (rule.report.effect ?? "write");
    const extra = cmd.program === "gh" ? storable(args, sub.length) : undefined;
    return {
      class: rule.report.class,
      kind: rule.report.kind,
      effect,
      target: joinTarget(
        ...[cmd.program, ...args.positionals.slice(0, sub.length)].map((w) => safeWord(w)),
        extra,
        safeWord(args.flags.get("-R") ?? args.flags.get("--repo"))
      ),
      words: sub.length + (extra ? 1 : 0),
      fixed: sub.length,
    };
  }
  return null;
}

const MAIN_BRANCH = /^(?:main|master)$/;
const GIT_PUSH_BOOLEAN_FLAGS = [
  "-u",
  "--set-upstream",
  "-f",
  "--force",
  "--force-with-lease",
  "--force-if-includes",
  "--tags",
  "--follow-tags",
  "--no-verify",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--atomic",
  "--prune",
  "-d",
  "--delete",
  "--all",
  "--mirror",
  "--branches",
  "--porcelain",
  "--progress",
];
const CURRENT_BRANCH =
  /^(?:HEAD|@|\$\(git (?:branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)\))$/;

function classifyGit(ctx: RuleContext): Hit | null {
  const words = ctx.cmd.argv;
  let dir = ctx.dir;
  let i = 1;
  for (; i < words.length && words[i].startsWith("-"); i++) {
    if (words[i] === "-C")
      dir =
        dir !== undefined && words[i + 1] !== undefined ? joinPath(dir, words[i + 1]) : undefined;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(words[i]))
      i++;
  }
  if (words[i] !== "push") return null;

  const args = parseArgs(
    words.slice(i + 1),
    ["-o", "--push-option", "--repo", "--receive-pack", "--exec"],
    GIT_PUSH_BOOLEAN_FLAGS
  );
  const short = [...args.flags.keys()].filter((f) => /^-[a-zA-Z]+$/.test(f)).join("");
  if (hasFlag(args, ["--dry-run", "--help"]) || short.includes("n")) return null;
  const forceFlag =
    short.includes("f") ||
    [...args.flags.keys()].some((f) => f === "--force" || f.startsWith("--force-"));
  const deleting = hasFlag(args, ["--delete"]) || short.includes("d");
  const [remote, ...refspecs] = args.positionals;
  const remoteName = remote === undefined ? undefined : (storable(args, 0) ?? "…");

  let branches: (string | undefined)[];
  let forced = forceFlag;
  if (hasFlag(args, ["--all", "--mirror", "--branches"])) {
    branches = ["main"];
  } else if (refspecs.length === 0) {
    if (hasFlag(args, ["--tags"])) return null;
    branches = [ctx.branch(dir)];
  } else {
    branches = [];
    for (const spec of refspecs) {
      const plus = spec.startsWith("+");
      if (plus) forced = true;
      const body = plus ? spec.slice(1) : spec;
      const colon = body.indexOf(":");
      let dst = deleting || colon === -1 ? body : body.slice(colon + 1) || body.slice(0, colon);
      if (dst.startsWith("refs/tags/")) continue;
      if (CURRENT_BRANCH.test(dst)) {
        branches.push(ctx.branch(dir));
        continue;
      }
      if (dst.startsWith("refs/heads/")) dst = dst.slice("refs/heads/".length);
      branches.push(dst);
    }
  }

  const main = branches.find((b) => b !== undefined && MAIN_BRANCH.test(b));
  if (main === undefined && !forced) return null;
  const branch = main ?? branches.find((b) => b !== undefined);
  return {
    class: "push-merge-main",
    kind:
      main !== undefined ? (forced ? "git-push-force-main" : "git-push-main") : "git-push-force",
    effect: "write",
    target: [remoteName, safeWord(branch) ?? "?"].filter((p) => p !== undefined).join("/"),
    words: 1 + args.positionals.length,
    fixed: 1,
    args: {
      positionals: ["push", ...args.positionals],
      flags: args.flags,
      certain: [true, ...args.certain],
    },
  };
}

function classifyGh(ctx: RuleContext): Hit | null {
  const { args } = ctx;
  if (args.positionals[0] !== "api") return classifyByTable(ctx);
  const endpoint = args.positionals[1] ?? "";
  const fields = ["-f", "-F", "--field", "--raw-field", "--input"];
  const method = String(
    args.flags.get("-X") ?? args.flags.get("--method") ?? (hasFlag(args, fields) ? "POST" : "GET")
  ).toUpperCase();
  if (method === "GET") return null;
  if (endpoint === "graphql" && !ctx.cmd.argv.some((w) => /\bmutation\b/.test(w))) return null;
  const merge = /\/pulls\/\d+\/merge$/.test(endpoint);
  return {
    class: merge ? "push-merge-main" : "spend-outward",
    kind: merge ? "gh-pr-merge" : "github-write",
    effect: "write",
    target: joinTarget("gh api", safeWord(method), storable(args, 1)),
    words: 1,
    fixed: 1,
  };
}

function classifyAws(ctx: RuleContext): Hit | null {
  const { args, cmd } = ctx;
  const [service, operation = ""] = args.positionals;
  if (service === undefined) return null;
  const profile = safeWord(args.flags.get("--profile")) ?? safeWord(cmd.env.AWS_PROFILE);
  const target = joinTarget(
    storable(args, 0),
    storable(args, 1),
    profile ? `@${profile}` : undefined
  );
  if (AWS_PURCHASE_OPERATION.test(operation)) {
    return { class: "spend-outward", kind: "purchase", effect: "write", target };
  }
  let read = AWS_LOCAL_SERVICES.includes(service) || AWS_READ_OPERATION.test(operation);
  if (service === "s3" && ["cp", "sync"].includes(operation)) {
    read = !(args.positionals[3] ?? "").startsWith("s3://");
  }
  if (hasFlag(args, ["--dryrun", "--dry-run", "--no-execute-changeset"])) read = true;
  return { class: "cloud-prod", kind: "aws", effect: read ? "read" : "write", target };
}

/** Words in front of the first flag: the command group path of `az` and `gcloud` */
function leadingWords(cmd: ShellCommand): string[] {
  const end = cmd.argv.findIndex((w, i) => i > 0 && w.startsWith("-"));
  return cmd.argv.slice(1, end === -1 ? undefined : end);
}

function classifyAz(ctx: RuleContext): Hit | null {
  const path = leadingWords(ctx.cmd);
  if (path.length === 0) return null;
  let read =
    path[0] === "account" ||
    ["login", "logout", "version", "find"].includes(path[0]) ||
    AZ_READ_VERB.test(path[path.length - 1]);
  if (path[0] === "rest") {
    read = /^get$/i.test(
      String(ctx.args.flags.get("--method") ?? ctx.args.flags.get("-m") ?? "get")
    );
  }
  return {
    class: "cloud-prod",
    kind: "az",
    effect: read ? "read" : "write",
    target: joinTarget(...path.slice(0, 4).map((w) => safeWord(w))),
    words: Math.min(path.length, 4),
  };
}

function classifyGcloud(ctx: RuleContext): Hit | null {
  const path = leadingWords(ctx.cmd);
  if (path.length === 0) return null;
  const verbAt = path.findIndex(
    (w, i) => i > 0 && (GCLOUD_READ_VERB.test(w) || GCLOUD_WRITE_VERB.test(w))
  );
  const read =
    GCLOUD_LOCAL_GROUPS.includes(path[0]) ||
    (verbAt !== -1 && GCLOUD_READ_VERB.test(path[verbAt]) && !GCLOUD_WRITE_VERB.test(path[verbAt]));
  const project = safeWord(ctx.args.flags.get("--project"));
  const shown = verbAt === -1 ? Math.min(path.length, 3) : verbAt + 1;
  return {
    class: "cloud-prod",
    kind: "gcloud",
    effect: read ? "read" : "write",
    target: joinTarget(
      ...path.slice(0, shown).map((w) => safeWord(w)),
      project ? `@${project}` : undefined
    ),
    words: shown,
  };
}

function classifyGsutil(ctx: RuleContext): Hit | null {
  const [verb, ...rest] = ctx.args.positionals;
  if (verb === undefined) return null;
  let read = GSUTIL_READ_VERBS.includes(verb);
  if (["cp", "rsync", "mv"].includes(verb))
    read = verb !== "mv" && !(rest[rest.length - 1] ?? "").startsWith("gs://");
  return {
    class: "cloud-prod",
    kind: "gsutil",
    effect: read ? "read" : "write",
    target: storable(ctx.args, 0),
    words: 1,
  };
}

function classifyKubectl(ctx: RuleContext): Hit | null {
  const { args } = ctx;
  const [verb, resource] = args.positionals;
  if (verb === undefined || KUBECTL_LOCAL_VERBS.includes(verb)) return null;
  const read =
    KUBECTL_READ_VERBS.includes(verb) ||
    (verb === "rollout" && ["status", "history"].includes(resource ?? "")) ||
    args.flags.has("--dry-run");
  const context = safeWord(args.flags.get("--context"));
  return {
    class: "cloud-prod",
    kind: "kubectl",
    effect: read ? "read" : "write",
    target: joinTarget(storable(args, 0), storable(args, 1), context ? `@${context}` : undefined),
  };
}

/** Host of a URL, without credentials, port, path or query */
function hostOf(url: string): string | undefined {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]*@)?([A-Za-z0-9.-]+)(?::\d+)?(?:[/?#]|$)/i.exec(
    url
  );
  return m ? m[1].toLowerCase() : undefined;
}

function classifyHttp(ctx: RuleContext): Hit | null {
  const { args, cmd } = ctx;
  const urls = [...args.positionals, String(args.flags.get("--url") ?? "")].filter((w) =>
    /^https?:\/\/|^[\w-]+(\.[\w-]+)+\//.test(w)
  );
  const method = String(
    args.flags.get("-X") ?? args.flags.get("--request") ?? args.flags.get("--method") ?? ""
  );
  const sends =
    hasFlag(args, HTTP_BODY_FLAGS) ||
    /^(?:post|put|patch|delete)$/i.test(method) ||
    (["http", "https", "xh"].includes(cmd.program) &&
      args.positionals.some((w) => /^(?:post|put|patch)$/i.test(w) || /^[\w.-]+:?=/.test(w)));
  if (!sends) return null;
  for (const url of urls) {
    const host = hostOf(url);
    const rule =
      host && HTTP_HOST_RULES.find((r) => host === r.host || host.endsWith(`.${r.host}`));
    if (rule)
      return { class: "spend-outward", kind: rule.kind, effect: "write", target: host, words: 0 };
  }
  return null;
}

function mentionsProd(cmd: ShellCommand): boolean {
  return [...cmd.argv.slice(1), ...Object.values(cmd.env)].some((w) => PROD_TOKEN.test(w));
}

/** `host/database` of the first database URL in the command, or the `-h`/`--host` value */
function databaseTarget(cmd: ShellCommand, args: ParsedArgs): string | undefined {
  for (const word of [...cmd.argv.slice(1), ...Object.values(cmd.env)]) {
    const url = DB_URL.exec(word);
    if (url) {
      const host = hostOf(url[0]);
      const db = /^[a-z][a-z0-9+.-]*:\/\/[^/]*\/([A-Za-z0-9_-]+)/i.exec(url[0]);
      return safeWord(db ? `${host}/${db[1]}` : host);
    }
  }
  return safeWord(args.flags.get("--host") ?? args.flags.get("-h"));
}

function classifyDatabase(ctx: RuleContext): Hit | null {
  const { cmd, args } = ctx;
  const client = DB_CLIENTS.includes(cmd.program);
  const url = [...cmd.argv.slice(1), ...Object.values(cmd.env)].some(
    (w) => DB_URL.test(w) && PROD_TOKEN.test(w)
  );
  if (!(client && mentionsProd(cmd)) && !url) return null;

  let effect: GateEffect = "write";
  if (DB_DUMP_PROGRAMS.includes(cmd.program)) {
    effect = "read";
  } else if (client && !DB_LOAD_PROGRAMS.includes(cmd.program)) {
    const statement =
      cmd.program === "redis-cli"
        ? args.positionals.find((w) => !DB_URL.test(w))
        : DB_STATEMENT_FLAGS.map((f) => args.flags.get(f)).find(
            (v): v is string => typeof v === "string"
          );
    if (statement !== undefined) {
      effect = (
        cmd.program === "redis-cli" ? REDIS_READ.test(statement) : !SQL_WRITE.test(statement)
      )
        ? "read"
        : "write";
    }
  }
  return {
    class: "cloud-prod",
    kind: "prod-db",
    effect,
    target: joinTarget(safeWord(cmd.program), databaseTarget(cmd, args) ?? "prod"),
    words: 0,
  };
}

function classifyProdEnv(ctx: RuleContext): Hit | null {
  const { cmd, args } = ctx;
  if (PROD_ENV_EXEMPT.includes(cmd.program)) return null;
  const named =
    PROD_ENV_FLAGS.some((f) => PROD_VALUE.test(String(args.flags.get(f) ?? ""))) ||
    hasFlag(args, PROD_BARE_FLAGS) ||
    PROD_ENV_NAMES.some((n) => PROD_VALUE.test(cmd.env[n] ?? ""));
  if (!named) return null;
  const read =
    !hasFlag(args, WRITE_FLAGS) &&
    (hasFlag(args, DRY_FLAGS) || args.positionals.some((w) => READ_WORD.test(w)));
  return {
    class: "cloud-prod",
    kind: "prod-env",
    effect: read ? "read" : "write",
    target: joinTarget(
      safeWord(cmd.program),
      subcommandWord(args, 0),
      subcommandWord(args, 1),
      "@prod"
    ),
    words: 0,
  };
}

function classifyPaidRun(ctx: RuleContext): Hit | null {
  const { cmd, args } = ctx;
  const hit = (target: string | undefined, words = 0): Hit => ({
    class: "spend-outward",
    kind: "paid-api",
    effect: "write",
    target,
    words,
  });
  // The repository's own experiment runner; the provider is set in its config file
  const runner =
    cmd.program === "awp" ||
    cmd.interpreter !== undefined ||
    NPM_LIKE.some((p) => p === cmd.program);
  const experiment =
    args.positionals.slice(0, 2).includes("run-experiment") ||
    (args.positionals[0] === "experiment" && ["cycle", "run"].includes(args.positionals[1] ?? ""));
  const offline = /^(?:sim|replay|mock|fake)$/.test(String(args.flags.get("--provider") ?? ""));
  if (runner && experiment && !offline && !hasFlag(args, ["--help"]))
    return hit("run-experiment", 1);
  if (PROVIDER_KEY_ENV.some((n) => (cmd.env[n] ?? "") !== "")) return hit(safeWord(cmd.program));
  if (cmd.inline !== undefined && /\b(?:openai|anthropic)\b/i.test(cmd.inline))
    return hit(safeWord(cmd.program));
  return null;
}

function classifyDeployScript(ctx: RuleContext): Hit | null {
  const name = ctx.cmd.program;
  const script = ctx.cmd.interpreter !== undefined || ctx.cmd.argv[0].includes("/");
  if (!script || !/^deploy(?:[._-][\w.-]*)?$|[._-]deploy(?:\.\w+)?$/i.test(name)) return null;
  return {
    class: "cloud-prod",
    kind: "deploy",
    effect: hasFlag(ctx.args, DRY_FLAGS) ? "read" : "write",
    target: safeWord(name),
    words: 0,
  };
}

/**
 * Programs that only print, search or show text. Their arguments are words to
 * print or patterns to find, so no rule reads them.
 */
const TEXT_PROGRAMS = [
  "echo",
  "printf",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "cat",
  "less",
  "more",
  "head",
  "tail",
  "wc",
  "ls",
  "man",
  "which",
  "type",
  "export",
];

/** Classifiers by program; a program without one uses `COMMAND_RULES` */
const PROGRAM_CLASSIFIERS: Record<string, (ctx: RuleContext) => Hit | null> = {
  git: classifyGit,
  gh: classifyGh,
  aws: classifyAws,
  az: classifyAz,
  gcloud: classifyGcloud,
  gsutil: classifyGsutil,
  kubectl: classifyKubectl,
  ...Object.fromEntries(HTTP_CLIENTS.map((p) => [p, classifyHttp])),
};

/** Rules that apply to any program; one of a class the program rule already reported is skipped */
const GENERIC_CLASSIFIERS: ((ctx: RuleContext) => Hit | null)[] = [
  classifyDatabase,
  classifyProdEnv,
  classifyDeployScript,
  classifyPaidRun,
];

// ─────────────────────────────────────────────────────────────────────────────
// Entry points
// ─────────────────────────────────────────────────────────────────────────────

function joinPath(base: string, path: string): string | undefined {
  if (/[$`*?]/.test(path) || path.startsWith("~")) return undefined;
  const parts = (path.startsWith("/") ? path : `${base}/${path}`).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

function classifyBash(
  command: string,
  call: GateToolCall,
  options: GateClassifyOptions
): GateClassification[] {
  const results: GateClassification[] = [];
  const root = joinPath("/", call.cwd);
  let dir = root;
  for (const cmd of parseShellCommands(command)) {
    if (TEXT_PROGRAMS.includes(cmd.program)) continue;
    if (cmd.program === "cd" || cmd.program === "pushd") {
      const to = cmd.argv[1];
      dir = dir !== undefined && to !== undefined && to !== "-" ? joinPath(dir, to) : undefined;
      continue;
    }
    const args = parseArgs(
      cmd.argv.slice(1),
      [...(VALUE_FLAGS[cmd.program] ?? []), ...COMMON_VALUE_FLAGS],
      BOOLEAN_FLAGS[cmd.program]
    );
    const ctx: RuleContext = {
      cmd,
      args,
      dir,
      branch: (at) => {
        if (at === undefined) return undefined;
        return at === root && call.gitBranch !== undefined
          ? call.gitBranch
          : options.resolveBranch?.(at);
      },
    };
    const hits: Hit[] = [];
    const own = (PROGRAM_CLASSIFIERS[cmd.program] ?? classifyByTable)(ctx);
    if (own) hits.push(own);
    for (const generic of GENERIC_CLASSIFIERS) {
      const hit = generic(ctx);
      if (hit && !hits.some((h) => h.class === hit.class)) hits.push(hit);
    }
    for (const hit of hits) {
      const target = hit.target === undefined ? undefined : redactText(hit.target, GATE_TARGET_MAX);
      results.push({
        class: hit.class,
        kind: hit.kind,
        effect: hit.effect,
        ...(target ? { target } : {}),
        summary: summarize(cmd, hit.args ?? args, hit.words ?? 2, hit.fixed ?? 0),
      });
    }
  }
  return results;
}

function textLength(input: Record<string, unknown>, keys: string[]): number {
  let n = 0;
  for (const key of keys) {
    if (typeof input[key] === "string") n += (input[key] as string).length;
  }
  return n;
}

function recipientCount(input: Record<string, unknown>): number {
  let n = 0;
  for (const key of ["to", "cc", "bcc", "recipients"]) {
    const value = input[key];
    if (Array.isArray(value)) n += value.length;
    else if (typeof value === "string" && value.trim() !== "")
      n += value.split(/[,;]/).filter((s) => s.trim() !== "").length;
  }
  return n;
}

function classifyMcp(call: GateToolCall): GateClassification[] {
  const m = /^mcp__(.+?)__(.+)$/.exec(call.tool);
  if (!m) return [];
  const server = m[1];
  const tool = m[2].replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  if (/draft/i.test(tool)) return [];
  const rule = MCP_RULES.find((r) => r.service.test(`${server}__${tool}`) && r.verb.test(tool));
  if (!rule) return [];

  const input = (call.input !== null && typeof call.input === "object" ? call.input : {}) as Record<
    string,
    unknown
  >;
  const name = redactText(call.tool, 100);
  const length = textLength(input, [
    "text",
    "message",
    "body",
    "htmlBody",
    "content",
    "markdown_text",
  ]);
  let target: string | undefined;
  let summary = name;
  if (rule.kind === "slack-send") {
    const raw = input.channel_id ?? input.channel ?? input.channel_name;
    const channel =
      typeof raw === "string" && /^[#@]?[\w.-]{1,40}$/.test(raw) && !looksSecret(raw)
        ? raw
        : undefined;
    target = channel;
    summary = `${name}${channel ? ` channel=${channel}` : ""} length=${length}${input.thread_ts ? " thread=yes" : ""}`;
  } else if (rule.kind === "email-send") {
    const recipients = recipientCount(input);
    const attachments = Array.isArray(input.attachments) ? input.attachments.length : 0;
    target = `${recipients} recipient${recipients === 1 ? "" : "s"}`;
    summary = `${name} recipients=${recipients} length=${length}${attachments ? ` attachments=${attachments}` : ""}`;
  }
  return [
    {
      class: "spend-outward",
      kind: rule.kind,
      effect: "write",
      ...(target ? { target } : {}),
      summary,
    },
  ];
}

/**
 * Classify one tool call. Returns one entry per risky part of the call (a
 * command line can have several), and an empty list for a call in no class.
 * Never throws.
 */
export function classifyToolCall(
  call: GateToolCall,
  options: GateClassifyOptions = {}
): GateClassification[] {
  try {
    if (call.tool === "Bash") {
      const command = (call.input as { command?: unknown } | null)?.command;
      return typeof command === "string" ? classifyBash(command, call, options) : [];
    }
    if (call.tool.startsWith("mcp__")) return classifyMcp(call);
    return [];
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Policy engine vocabulary
// ─────────────────────────────────────────────────────────────────────────────

/** The action a classification is evaluated as by the policy engine */
export interface GatePolicyAction {
  toolName: string;
  capability: string;
  toolArgs: Record<string, unknown>;
}

/**
 * Translate a classification into the policy engine's action shape. The policy
 * decides on it with `approvals.highBlastRadiusArgRules` over `class`,
 * `classKind` (`<class>/<kind>`) and `classEffect` (`<class>/<effect>`), or
 * with `approvals.requireApprovalForCapabilities` over `gate:<class>`.
 */
export function gatePolicyAction(tool: string, c: GateClassification): GatePolicyAction {
  return {
    toolName: tool,
    capability: `gate:${c.class}`,
    toolArgs: {
      class: c.class,
      kind: c.kind,
      effect: c.effect,
      classKind: `${c.class}/${c.kind}`,
      classEffect: `${c.class}/${c.effect}`,
      ...(c.target !== undefined ? { target: c.target } : {}),
    },
  };
}

const rule = (argPath: string, match: string, reason: string) => ({
  toolName: "*",
  argPath,
  match,
  reason,
});

/**
 * The fleet policy `awp gate init` writes. Pushes and merges to main, writes to
 * cloud and production, and spending or outward actions need a person; reads,
 * GitHub pull request and issue writes, and force pushes to other branches are
 * allowed and recorded.
 */
export const DEFAULT_FLEET_POLICY: PartialGovernancePolicy = {
  id: "policy:fleet-shadow",
  name: "Fleet gate policy (shadow)",
  mode: "advisory",
  approvals: {
    highBlastRadiusArgRules: [
      rule("classKind", "push-merge-main/git-push-main", "Push to the main branch"),
      rule("classKind", "push-merge-main/git-push-force-main", "Force push to the main branch"),
      rule("classKind", "push-merge-main/gh-pr-merge", "Merge of a pull request"),
      rule("classEffect", "cloud-prod/write", "Write to cloud or production"),
      rule("classKind", "spend-outward/paid-api", "Paid model or API run"),
      rule("classKind", "spend-outward/purchase", "Purchase"),
      rule("classKind", "spend-outward/publish", "Public release or package publish"),
      rule("classKind", "spend-outward/slack-send", "Slack message sent to other people"),
      rule("classKind", "spend-outward/email-send", "Email sent to other people"),
    ],
  },
};
