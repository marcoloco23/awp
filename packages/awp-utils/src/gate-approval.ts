/**
 * Signed approvals of the enforcing gate.
 *
 * A session that is governed by the gate runs with the rights of the person
 * who started it, so it can write every file that person can. What it does not
 * have is the approver's passphrase. An approval therefore counts only as a
 * grant that is signed with the approver key (Ed25519), whose private half is
 * stored encrypted under that passphrase (scrypt, AES-256-GCM). The hook
 * verifies a grant against the public key it trusts.
 *
 * File system access here is synchronous and small: the hook calls it on the
 * path of a tool call.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  verify,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stableJson } from "./gate-digest.js";

/** A root-owned copy of the public key, which a session cannot replace */
export const SYSTEM_TRUST_FILE = "/etc/awp/gate-approver.json";

/** Shortest passphrase `createApproverKey` accepts */
export const PASSPHRASE_MIN = 12;

/** Words a passphrase must not be made of alone */
const COMMON_WORDS = [
  "password",
  "passphrase",
  "passwort",
  "qwerty",
  "qwertz",
  "asdf",
  "uiop",
  "zxcv",
  "letmein",
  "welcome",
  "admin",
  "changeme",
  "secret",
  "iloveyou",
  "monkey",
  "dragon",
  "master",
  "login",
  "abc",
  "test",
  "gate",
  "awp",
  "approve",
  "approver",
];

/**
 * Why a passphrase is not accepted; undefined when it is. The private key is
 * a file a session can read, so the passphrase is all that protects it: short
 * ones, one repeated character, digits only, runs of the alphabet and common
 * words (with digits or signs around them) are refused.
 */
export function passphraseProblem(passphrase: string): string | undefined {
  if (passphrase.length < PASSPHRASE_MIN)
    return `The passphrase needs at least ${PASSPHRASE_MIN} characters.`;
  const trivial = "This passphrase is too easy to guess. Use several unrelated words.";
  if (new Set(passphrase).size < 5) return trivial;
  if (/^\d+$/.test(passphrase)) return trivial;
  let rest = passphrase.toLowerCase().replace(/[^a-z]/g, "");
  if ("abcdefghijklmnopqrstuvwxyz".includes(rest) || "zyxwvutsrqponmlkjihgfedcba".includes(rest))
    return trivial;
  // What is left after taking the common words out, longest first
  for (const word of [...COMMON_WORDS].sort((a, b) => b.length - a.length))
    rest = rest.split(word).join("");
  return rest.length < 4 ? trivial : undefined;
}

/** Largest scope a grant can have */
export const GRANT_MAX_MINUTES = 24 * 60;

/** A grant issued further in the future than this is not accepted: the clock went backwards */
export const CLOCK_SKEW_MS = 5 * 60_000;

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32 } as const;
const SCRYPT_MAXMEM = 96 * 1024 * 1024;

/** Paths of the approver key and the grants inside the fleet workspace */
export function approvalPaths(fleet: string): {
  key: string;
  trust: string;
  policySignature: string;
  grants: string;
  revoked: string;
} {
  const dir = join(fleet, "gate");
  return {
    key: join(dir, "approver-key.json"),
    trust: join(dir, "approver.json"),
    policySignature: join(dir, "policy.sig.json"),
    grants: join(dir, "grants"),
    revoked: join(dir, "grants", "revoked"),
  };
}

/** The public half of an approver key */
export interface TrustedKey {
  v: 1;
  /** First 16 hex characters of the SHA-256 of the public key */
  keyId: string;
  /** Ed25519 public key, SPKI DER, base64 */
  publicKey: string;
  createdAt: string;
  /** Keys this one replaced: grants signed with them are no longer accepted */
  replaces?: string[];
}

/** The approver key as stored: the private half only encrypted */
export interface ApproverKeyFile extends TrustedKey {
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: { name: "aes-256-gcm"; iv: string; tag: string; data: string };
}

export class ApproverKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApproverKeyError";
  }
}

const keyIdOf = (publicKey: Buffer): string =>
  createHash("sha256").update(publicKey).digest("hex").slice(0, 16);

function writeAtomic(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { encoding: "utf-8", mode });
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Create an approver key and store it in the fleet workspace, the private half
 * encrypted under `passphrase`. The passphrase is not stored anywhere. Returns
 * the public half. `replaces` names the keys this one takes over from.
 */
export function createApproverKey(
  fleet: string,
  passphrase: string,
  options: { now?: Date; replaces?: string[] } = {}
): TrustedKey {
  const problem = passphraseProblem(passphrase);
  if (problem) throw new ApproverKeyError(problem);
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ type: "spki", format: "der" });
  const privateKey = pair.privateKey.export({ type: "pkcs8", format: "der" });
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const secret = scryptSync(passphrase, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT_MAXMEM,
  });
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  const data = Buffer.concat([cipher.update(privateKey), cipher.final()]);
  const trusted: TrustedKey = {
    v: 1,
    keyId: keyIdOf(publicKey),
    publicKey: publicKey.toString("base64"),
    createdAt: (options.now ?? new Date()).toISOString(),
    ...(options.replaces && options.replaces.length > 0 ? { replaces: options.replaces } : {}),
  };
  const file: ApproverKeyFile = {
    ...trusted,
    kdf: { name: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64") },
    cipher: {
      name: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    },
  };
  const paths = approvalPaths(fleet);
  writeAtomic(paths.key, JSON.stringify(file, null, 2) + "\n");
  writeAtomic(paths.trust, JSON.stringify(trusted, null, 2) + "\n", 0o644);
  return trusted;
}

/** A private key held in memory for one command */
export interface UnlockedKey {
  keyId: string;
  sign(payload: unknown): string;
}

/** Decrypt the approver key with the passphrase. Throws `ApproverKeyError` when there is no key or the passphrase is wrong. */
export function unlockApproverKey(fleet: string, passphrase: string): UnlockedKey {
  const file = readJson<ApproverKeyFile>(approvalPaths(fleet).key);
  if (!file || file.kdf?.name !== "scrypt" || file.cipher?.name !== "aes-256-gcm")
    throw new ApproverKeyError('There is no approver key. Run "awp gate key init" first.');
  let der: Buffer;
  try {
    const secret = scryptSync(passphrase, Buffer.from(file.kdf.salt, "base64"), SCRYPT.keylen, {
      N: file.kdf.N,
      r: file.kdf.r,
      p: file.kdf.p,
      maxmem: SCRYPT_MAXMEM,
    });
    const decipher = createDecipheriv("aes-256-gcm", secret, Buffer.from(file.cipher.iv, "base64"));
    decipher.setAuthTag(Buffer.from(file.cipher.tag, "base64"));
    der = Buffer.concat([
      decipher.update(Buffer.from(file.cipher.data, "base64")),
      decipher.final(),
    ]);
  } catch {
    throw new ApproverKeyError("Wrong passphrase.");
  }
  const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  return {
    keyId: file.keyId,
    sign: (payload) => sign(null, Buffer.from(stableJson(payload)), key).toString("base64"),
  };
}

/** Where the key the hook trusts comes from */
export interface TrustAnchor {
  key: TrustedKey;
  /** `system`: a root-owned file a session cannot replace. `fleet`: a file in the fleet workspace. */
  source: "system" | "fleet";
  file: string;
  /** Set for a system file a session could change: it is then no better than the fleet copy */
  problem?: string;
}

/**
 * Why a system trust file does not protect the key; undefined when it does.
 * The file is worth something only if the user's own processes cannot write
 * it: owned by root, and not writable by group or others. The same holds for
 * the directory it is in (`directory`, when given): whoever can write that can
 * put another file in its place. Directories further up are not looked at.
 */
export function trustFileProblem(
  stat: { uid: number; mode: number },
  directory?: { uid: number; mode: number }
): string | undefined {
  if (stat.uid !== 0) return "it is not owned by root";
  if ((stat.mode & 0o022) !== 0) return "group or others can write it";
  if (directory !== undefined) {
    if (directory.uid !== 0) return "its directory is not owned by root";
    if ((directory.mode & 0o022) !== 0) return "group or others can write its directory";
  }
  return undefined;
}

/**
 * The public key grants are verified against: the system trust file when it
 * exists (`AWP_GATE_TRUST_FILE` names another path), else the copy in the
 * fleet workspace. Undefined when there is no usable key.
 */
export function loadTrustAnchor(
  fleet: string,
  env: NodeJS.ProcessEnv = process.env,
  stat: (file: string) => { uid: number; mode: number } = statSync
): TrustAnchor | undefined {
  const system = env.AWP_GATE_TRUST_FILE || SYSTEM_TRUST_FILE;
  for (const [source, file] of [
    ["system", system],
    ["fleet", approvalPaths(fleet).trust],
  ] as const) {
    if (!existsSync(file)) continue;
    const key = readJson<TrustedKey>(file);
    const valid =
      key !== undefined &&
      key !== null &&
      typeof key.publicKey === "string" &&
      typeof key.keyId === "string" &&
      keyIdOf(Buffer.from(key.publicKey, "base64")) === key.keyId;
    // A system file that cannot be read is not skipped: the fleet copy must not take its place
    if (!valid) return undefined;
    let problem: string | undefined;
    if (source === "system" && process.platform !== "win32") {
      try {
        problem = trustFileProblem(stat(file), stat(dirname(file)));
      } catch {
        problem = "its owner and mode cannot be read";
      }
    }
    return { key, source, file, ...(problem !== undefined ? { problem } : {}) };
  }
  return undefined;
}

/** True when `signature` is the trusted key's signature over `payload` */
export function verifySignature(key: TrustedKey, payload: unknown, signature: string): boolean {
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(key.publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      Buffer.from(stableJson(payload)),
      publicKey,
      Buffer.from(signature, "base64")
    );
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Grants
// ─────────────────────────────────────────────────────────────────────────────

/** How far an approval reaches */
export type GrantScope = "once" | "session" | "repo";

/** What the approver signs */
export interface GrantBody {
  v: 1;
  grantId: string;
  /** The approval request this answers */
  approvalId: string;
  scope: GrantScope;
  /** `once`: the digest of the one call that may run */
  digest?: string;
  /** `session` and `repo`: the class, kind and target of the calls that may run */
  class?: string;
  kind?: string;
  target?: string | null;
  /** `once` and `session`: the session that may run them */
  session?: string;
  /** `session` and `repo`: the repository they may run in */
  repoId?: string;
  /** For a push: where it goes (the remote's push URL and push refspecs) when the grant was given */
  dest?: string;
  harness: string;
  issuedAt: string;
  notAfter: string;
  /** Who decided, and through which channel */
  decidedBy: string;
  decidedVia: string;
}

export interface Grant extends GrantBody {
  keyId: string;
  signature: string;
}

/** Sign a grant body and store it as `gate/grants/<grantId>.json` */
export function issueGrant(fleet: string, key: UnlockedKey, body: GrantBody): Grant {
  const grant: Grant = { ...body, keyId: key.keyId, signature: key.sign(body) };
  writeAtomic(
    join(approvalPaths(fleet).grants, `${body.grantId}.json`),
    JSON.stringify(grant, null, 2) + "\n",
    0o644
  );
  return grant;
}

/** Why a grant is not accepted; undefined when it is */
export function grantProblem(
  grant: Grant | undefined,
  anchor: TrustAnchor | undefined,
  now: Date
): string | undefined {
  if (!anchor) return "no trusted approver key";
  if (!grant || typeof grant !== "object") return "not a grant";
  const { keyId, signature, ...body } = grant;
  if (typeof signature !== "string" || typeof keyId !== "string") return "not signed";
  if (keyId !== anchor.key.keyId) return `signed with another key (${String(keyId).slice(0, 16)})`;
  if (!verifySignature(anchor.key, body, signature)) return "signature does not verify";
  const issued = Date.parse(body.issuedAt);
  const until = Date.parse(body.notAfter);
  if (!Number.isFinite(issued) || !Number.isFinite(until)) return "no validity period";
  if (until - issued > GRANT_MAX_MINUTES * 60_000) return "valid for longer than 24 hours";
  if (issued - now.getTime() > CLOCK_SKEW_MS) return "issued in the future";
  if (until <= now.getTime()) return "expired";
  return undefined;
}

/** A grant file as found on disk */
export interface StoredGrant {
  file: string;
  grant: Grant | undefined;
}

/** Every grant file in `gate/grants`, also those that cannot be read */
export function listGrants(fleet: string): StoredGrant[] {
  const dir = approvalPaths(fleet).grants;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ file: join(dir, name), grant: readJson<Grant>(join(dir, name)) }));
}

/** The grant stored under an id */
export function readGrant(fleet: string, grantId: string): Grant | undefined {
  if (!/^[\w.-]+$/.test(grantId)) return undefined;
  return readJson<Grant>(join(approvalPaths(fleet).grants, `${grantId}.json`));
}

/** A grant that was taken out of use (`retireGrant`), as it was signed */
export function readRetiredGrant(fleet: string, grantId: string): Grant | undefined {
  if (!/^[\w.-]+$/.test(grantId)) return undefined;
  return readJson<Grant>(join(approvalPaths(fleet).revoked, `${grantId}.json`));
}

/** Take a grant out of use: its file moves to `gate/grants/revoked`. False when it is not there. */
export function retireGrant(fleet: string, grantId: string): boolean {
  if (!/^[\w.-]+$/.test(grantId)) return false;
  const paths = approvalPaths(fleet);
  const from = join(paths.grants, `${grantId}.json`);
  try {
    mkdirSync(paths.revoked, { recursive: true });
    renameSync(from, join(paths.revoked, `${grantId}.json`));
    return true;
  } catch {
    try {
      unlinkSync(from);
      return true;
    } catch {
      return false;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Policy signature
// ─────────────────────────────────────────────────────────────────────────────

/** Signature over the fleet policy, stored next to it */
export interface PolicySignature {
  v: 1;
  /** SHA-256 of the policy with sorted keys */
  policySha256: string;
  signedAt: string;
  /**
   * Counts up with every signature. The event log records the highest one, so
   * an earlier signed policy that is put back is recognised.
   */
  version: number;
  keyId: string;
  signature: string;
}

export const policySha256 = (policy: unknown): string =>
  createHash("sha256").update(stableJson(policy)).digest("hex");

/** Sign the fleet policy as it is now */
export function signPolicy(
  fleet: string,
  key: UnlockedKey,
  policy: unknown,
  now: Date = new Date(),
  version = 1
): PolicySignature {
  const body = {
    v: 1 as const,
    policySha256: policySha256(policy),
    signedAt: now.toISOString(),
    version,
  };
  const signed: PolicySignature = { ...body, keyId: key.keyId, signature: key.sign(body) };
  writeAtomic(approvalPaths(fleet).policySignature, JSON.stringify(signed, null, 2) + "\n", 0o644);
  return signed;
}

/** The version of the policy signature on disk; 0 when there is none or it has none */
export function signedPolicyVersion(fleet: string): number {
  const version = readJson<PolicySignature>(approvalPaths(fleet).policySignature)?.version;
  return typeof version === "number" && Number.isFinite(version) ? version : 0;
}

/**
 * Why the policy's signature is not accepted; undefined when it is.
 * `minVersion` is the highest version the event log has seen signed.
 */
export function policySignatureProblem(
  fleet: string,
  policy: unknown,
  anchor: TrustAnchor | undefined,
  minVersion = 0
): string | undefined {
  if (!anchor) return "no trusted approver key";
  const signed = readJson<PolicySignature>(approvalPaths(fleet).policySignature);
  if (!signed || typeof signed.signature !== "string") return "the policy is not signed";
  const { keyId, signature, ...body } = signed;
  if (keyId !== anchor.key.keyId) return "the policy is signed with another key";
  if (!verifySignature(anchor.key, body, signature)) return "the policy signature does not verify";
  if (body.policySha256 !== policySha256(policy))
    return "the policy was changed after it was signed";
  if ((typeof body.version === "number" ? body.version : 0) < minVersion)
    return `an older signed policy was put back (version ${body.version ?? 0}, the event log has ${minVersion})`;
  return undefined;
}
