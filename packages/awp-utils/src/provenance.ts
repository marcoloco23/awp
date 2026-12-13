import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProvenanceEnvelope, TrustTier } from "@agent-workspace/core";

// ============================================================================
// Pure-TS Base58BTC (W3C did:key multibase `z` encoding)
// ============================================================================

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, number>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, idx])
);

const ED25519_MULTICODEC_PREFIX = Buffer.from([0xed, 0x01]);
const ED25519_SPKI_DER_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Encode raw bytes to Base58BTC string (matches `bs58` and W3C `did:key` `z` multibase).
 */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros += 1;
  }

  let num = 0n;
  for (const byte of bytes) {
    num = (num << 8n) | BigInt(byte);
  }

  const chars: string[] = [];
  while (num > 0n) {
    const rem = Number(num % 58n);
    chars.push(BASE58_ALPHABET[rem]);
    num /= 58n;
  }

  return "1".repeat(leadingZeros) + chars.reverse().join("");
}

/**
 * Decode a Base58BTC string into raw bytes. Throws on invalid characters.
 */
export function decodeBase58(encoded: string): Buffer {
  if (encoded.length === 0) return Buffer.alloc(0);
  let leadingOnes = 0;
  while (leadingOnes < encoded.length && encoded[leadingOnes] === "1") {
    leadingOnes += 1;
  }

  let num = 0n;
  for (const ch of encoded) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) {
      throw new Error(`Invalid Base58BTC character "${ch}"`);
    }
    num = num * 58n + BigInt(val);
  }

  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();

  return Buffer.concat([Buffer.alloc(leadingOnes), Buffer.from(bytes)]);
}

// ============================================================================
// Per-Agent Ed25519 Identity Key Layer
// ============================================================================

/**
 * Per-agent Ed25519 cryptographic identity keypair compatible with W3C `did:key`.
 */
export interface AgentKeyPair {
  /** W3C decentralized identifier (`did:key:z6Mk...`) */
  did: string;
  /** Multibase-encoded Ed25519 public key (`z6Mk...`) */
  publicKeyMultibase: string;
  /** SPKI PEM-encoded Ed25519 public key */
  publicKeyPem: string;
  /** PKCS8 PEM-encoded Ed25519 private key */
  privateKeyPem: string;
}

/**
 * Convert an Ed25519 public `KeyObject` into a `did:key` and multibase identifier.
 */
export function publicKeyToDidKey(publicKey: KeyObject): {
  did: string;
  publicKeyMultibase: string;
  publicKeyPem: string;
} {
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPubKey = spkiDer.subarray(spkiDer.length - 32);
  const multicodecBytes = Buffer.concat([ED25519_MULTICODEC_PREFIX, rawPubKey]);
  const encoded = encodeBase58(multicodecBytes);
  return {
    did: `did:key:z${encoded}`,
    publicKeyMultibase: `z${encoded}`,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) as string,
  };
}

/**
 * Generate a fresh Ed25519 keypair and W3C `did:key:z6Mk...` identifier.
 */
export function generateAgentKeyPair(): AgentKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { did, publicKeyMultibase, publicKeyPem } = publicKeyToDidKey(publicKey);
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return { did, publicKeyMultibase, publicKeyPem, privateKeyPem };
}

/**
 * Derive the matching Ed25519 public key and `did:key` from an existing PKCS8 private key PEM.
 */
export function keyPairFromPrivatePem(privateKeyPem: string): AgentKeyPair {
  const privateKey = createPrivateKey(privateKeyPem);
  const publicKey = createPublicKey(privateKey);
  const { did, publicKeyMultibase, publicKeyPem } = publicKeyToDidKey(publicKey);
  return { did, publicKeyMultibase, publicKeyPem, privateKeyPem };
}

/**
 * Decode a self-verifying `did:key:z...` Ed25519 DID into a Node `KeyObject`.
 * Returns `null` when the DID is not an Ed25519 `did:key`.
 */
export function didKeyToPublicKey(did: string): KeyObject | null {
  if (!did.startsWith("did:key:z")) return null;
  try {
    const decoded = decodeBase58(did.slice("did:key:z".length));
    if (
      decoded.length !== 34 ||
      decoded[0] !== ED25519_MULTICODEC_PREFIX[0] ||
      decoded[1] !== ED25519_MULTICODEC_PREFIX[1]
    ) {
      return null;
    }
    const rawPubKey = decoded.subarray(2);
    const spkiDer = Buffer.concat([ED25519_SPKI_DER_PREFIX, rawPubKey]);
    return createPublicKey({ key: spkiDer, format: "der", type: "spki" });
  } catch {
    return null;
  }
}

/**
 * Decode an Ed25519 multibase public key (`z6Mk...`) into a Node `KeyObject`.
 */
export function multibaseToPublicKey(publicKeyMultibase: string): KeyObject | null {
  if (!publicKeyMultibase.startsWith("z")) return null;
  return didKeyToPublicKey(`did:key:${publicKeyMultibase}`);
}

/**
 * Load an existing Ed25519 keypair from `<workspaceRoot>/.awp/private-key.pem` or
 * generate and persist a new one via the workspace identity layer.
 */
export async function loadOrCreateWorkspaceKeyPair(
  workspaceRoot: string
): Promise<AgentKeyPair> {
  const awpDir = join(workspaceRoot, ".awp");
  const keyPath = join(awpDir, "private-key.pem");

  try {
    const existingPem = await readFile(keyPath, "utf-8");
    return keyPairFromPrivatePem(existingPem);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  await mkdir(awpDir, { recursive: true });
  const keyPair = generateAgentKeyPair();
  await writeFile(keyPath, keyPair.privateKeyPem, { encoding: "utf-8", mode: 0o600 });
  try {
    await chmod(keyPath, 0o600);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX permissions
  }
  return keyPair;
}

/**
 * Function resolving an agent DID to an Ed25519 public key (`KeyObject` or SPKI PEM).
 */
export type PublicKeyResolver = (did: string) => KeyObject | string | null | undefined;

/**
 * In-memory registry mapping agent DIDs (both `did:key:z...` and custom DIDs such as
 * `did:awp:...`) to their Ed25519 public/private keys for signing and read verification.
 */
export class AgentKeyRegistry {
  private readonly publicKeys = new Map<string, KeyObject>();
  private readonly privateKeys = new Map<string, KeyObject>();

  /**
   * Register a full Ed25519 keypair under `did` (defaults to `keyPair.did`).
   */
  registerKeyPair(keyPair: AgentKeyPair, did: string = keyPair.did): void {
    this.publicKeys.set(did, createPublicKey(keyPair.publicKeyPem));
    this.privateKeys.set(did, createPrivateKey(keyPair.privateKeyPem));
  }

  /**
   * Register a public key (PEM, `KeyObject`, or multibase `z...`) for `did`.
   */
  registerPublicKey(did: string, key: KeyObject | string): void {
    if (typeof key === "string") {
      const resolved = key.startsWith("z") ? multibaseToPublicKey(key) : createPublicKey(key);
      if (!resolved) {
        throw new Error(`Invalid Ed25519 public key for DID "${did}"`);
      }
      this.publicKeys.set(did, resolved);
    } else {
      this.publicKeys.set(did, key);
    }
  }

  /**
   * Resolve the Ed25519 public key for `did`, falling back to self-verifying `did:key:z...`.
   */
  resolvePublicKey(did: string): KeyObject | null {
    const registered = this.publicKeys.get(did);
    if (registered) return registered;
    return didKeyToPublicKey(did);
  }

  /**
   * Retrieve the registered Ed25519 private key for `did`, if available.
   */
  getPrivateKey(did: string): KeyObject | undefined {
    return this.privateKeys.get(did);
  }

  /**
   * Create a `PublicKeyResolver` callback bound to this registry.
   */
  asResolver(): PublicKeyResolver {
    return (did: string) => this.resolvePublicKey(did);
  }
}

// ============================================================================
// Signed Provenance Envelopes
// ============================================================================

const TRUST_TIER_RANK: Record<TrustTier, number> = {
  external_untrusted: 0,
  org_peer: 1,
  system: 2,
};

const VALID_TRUST_TIERS = new Set<string>(["system", "org_peer", "external_untrusted"]);

/**
 * Return the lower (more restrictive) of two trust tiers so relayed content can
 * never launder `external_untrusted` data upward into `org_peer` or `system`.
 */
export function minTrustTier(a: TrustTier, b: TrustTier): TrustTier {
  return TRUST_TIER_RANK[a] <= TRUST_TIER_RANK[b] ? a : b;
}

/**
 * Compute a deterministic SHA-256 hex content digest for an artifact or message body.
 */
export function computeContentHash(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

function canonicalJsonValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalJsonValue(v))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonValue(v)}`).join(",")}}`;
}

/**
 * Build the deterministic canonical string signed by Ed25519 for a `ProvenanceEnvelope`.
 */
export function canonicalProvenancePayload(
  envelope: Omit<ProvenanceEnvelope, "signature">
): string {
  return canonicalJsonValue({
    originatorDid: envelope.originatorDid,
    ...(envelope.humanOwner !== undefined ? { humanOwner: envelope.humanOwner } : {}),
    delegationChain: envelope.delegationChain,
    hopCount: envelope.hopCount,
    trustTier: envelope.trustTier,
    contentHash: envelope.contentHash,
    ...(envelope.signedAt !== undefined ? { signedAt: envelope.signedAt } : {}),
  });
}

/**
 * Input required to originate and sign a new `ProvenanceEnvelope`.
 */
export interface SignEnvelopeInput {
  originatorDid: string;
  humanOwner?: string;
  delegationChain?: string[];
  hopCount?: number;
  trustTier: TrustTier;
  content: string;
  signedAt?: string;
}

/**
 * Create and Ed25519-sign a `ProvenanceEnvelope` binding content hash, originator,
 * human owner, delegation chain, hop count, and trust tier.
 */
export function signProvenanceEnvelope(
  input: SignEnvelopeInput,
  privateKey: KeyObject | string
): ProvenanceEnvelope {
  if (!input.originatorDid) {
    throw new Error("originatorDid is required to sign a ProvenanceEnvelope");
  }
  if (!VALID_TRUST_TIERS.has(input.trustTier)) {
    throw new Error(`Invalid trustTier "${String(input.trustTier)}"`);
  }

  const delegationChain =
    input.delegationChain && input.delegationChain.length > 0
      ? [...input.delegationChain]
      : [input.originatorDid];

  if (delegationChain[0] !== input.originatorDid) {
    throw new Error(
      `delegationChain[0] ("${delegationChain[0]}") must match originatorDid ("${input.originatorDid}")`
    );
  }

  const hopCount = input.hopCount ?? delegationChain.length - 1;
  if (hopCount < delegationChain.length - 1) {
    throw new Error(
      `hopCount (${hopCount}) cannot be smaller than delegationChain.length - 1 (${delegationChain.length - 1})`
    );
  }

  const unsigned: Omit<ProvenanceEnvelope, "signature"> = {
    originatorDid: input.originatorDid,
    ...(input.humanOwner !== undefined ? { humanOwner: input.humanOwner } : {}),
    delegationChain,
    hopCount,
    trustTier: input.trustTier,
    contentHash: computeContentHash(input.content),
    signedAt: input.signedAt ?? new Date().toISOString(),
  };

  const payload = canonicalProvenancePayload(unsigned);
  const keyObj = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const sigBuffer = cryptoSign(null, Buffer.from(payload, "utf-8"), keyObj);

  return {
    ...unsigned,
    signature: `ed25519:${sigBuffer.toString("base64")}`,
  };
}

/**
 * Input for relaying an existing provenance-tracked item across another hop.
 */
export interface RelayEnvelopeInput {
  /** DID of the relaying agent signing this hop */
  relayDid: string;
  /** Relayed (possibly summarized or annotated) content body */
  content: string;
  /** Requested trust tier (clamped monotonically so trust can never escalate across hops) */
  trustTier?: TrustTier;
  /** Signing timestamp override */
  signedAt?: string;
}

/**
 * Extend an existing `ProvenanceEnvelope` across a relay hop without losing
 * `originatorDid`, `humanOwner`, or prior `delegationChain` entries, and without
 * allowing trust-tier escalation across proxy chains.
 */
export function extendProvenanceEnvelope(
  previous: ProvenanceEnvelope,
  input: RelayEnvelopeInput,
  relayPrivateKey: KeyObject | string
): ProvenanceEnvelope {
  if (!previous.originatorDid || previous.delegationChain.length === 0) {
    throw new Error("Cannot extend an invalid ProvenanceEnvelope missing originatorDid or chain");
  }
  const effectiveTrustTier = input.trustTier
    ? minTrustTier(previous.trustTier, input.trustTier)
    : previous.trustTier;

  return signProvenanceEnvelope(
    {
      originatorDid: previous.originatorDid,
      humanOwner: previous.humanOwner,
      delegationChain: [...previous.delegationChain, input.relayDid],
      hopCount: previous.hopCount + 1,
      trustTier: effectiveTrustTier,
      content: input.content,
      signedAt: input.signedAt,
    },
    relayPrivateKey
  );
}

/**
 * Machine-readable failure reason codes for provenance verification.
 */
export type ProvenanceVerificationCode =
  | "MISSING_ENVELOPE"
  | "UNSIGNED"
  | "INVALID_STRUCTURE"
  | "CONTENT_HASH_MISMATCH"
  | "UNKNOWN_SIGNER_KEY"
  | "INVALID_SIGNATURE";

/**
 * Result of verifying a `ProvenanceEnvelope` against its content and Ed25519 signer key.
 */
export interface ProvenanceVerificationResult {
  valid: boolean;
  code?: ProvenanceVerificationCode;
  reason?: string;
  signerDid?: string;
  originatorDid?: string;
}

/**
 * Error thrown when an unsigned or tampered `ProvenanceEnvelope` is rejected on read or write.
 */
export class ProvenanceVerificationError extends Error {
  readonly code: ProvenanceVerificationCode;

  constructor(code: ProvenanceVerificationCode, message: string) {
    super(message);
    this.name = "ProvenanceVerificationError";
    this.code = code;
  }
}

/**
 * Verify a `ProvenanceEnvelope` on read: enforces presence of Ed25519 signature,
 * structural chain/hop invariants, SHA-256 `contentHash` match, and cryptographic
 * Ed25519 signature validity against the signer's public key.
 */
export function verifyProvenanceEnvelope(
  envelope: ProvenanceEnvelope | undefined,
  content: string,
  keyResolver?: PublicKeyResolver
): ProvenanceVerificationResult {
  if (!envelope) {
    return {
      valid: false,
      code: "MISSING_ENVELOPE",
      reason: "Missing ProvenanceEnvelope",
    };
  }

  if (!envelope.signature || !envelope.signature.startsWith("ed25519:")) {
    return {
      valid: false,
      code: "UNSIGNED",
      reason: "ProvenanceEnvelope is unsigned or missing ed25519 signature prefix",
      originatorDid: envelope.originatorDid,
    };
  }

  if (
    !envelope.originatorDid ||
    !Array.isArray(envelope.delegationChain) ||
    envelope.delegationChain.length === 0 ||
    envelope.delegationChain[0] !== envelope.originatorDid ||
    !Number.isInteger(envelope.hopCount) ||
    envelope.hopCount < envelope.delegationChain.length - 1 ||
    !VALID_TRUST_TIERS.has(envelope.trustTier)
  ) {
    return {
      valid: false,
      code: "INVALID_STRUCTURE",
      reason: "ProvenanceEnvelope violates originator/chain/hopCount/trustTier invariants",
      originatorDid: envelope.originatorDid,
    };
  }

  const expectedHash = computeContentHash(content);
  if (envelope.contentHash !== expectedHash) {
    return {
      valid: false,
      code: "CONTENT_HASH_MISMATCH",
      reason: `Content hash mismatch: envelope claims ${envelope.contentHash}, actual is ${expectedHash}`,
      originatorDid: envelope.originatorDid,
    };
  }

  const signerDid = envelope.delegationChain[envelope.delegationChain.length - 1];
  let resolvedKey: KeyObject | null = null;
  if (keyResolver) {
    const raw = keyResolver(signerDid);
    if (raw) {
      resolvedKey = typeof raw === "string" ? createPublicKey(raw) : raw;
    }
  }
  if (!resolvedKey) {
    resolvedKey = didKeyToPublicKey(signerDid);
  }

  if (!resolvedKey) {
    return {
      valid: false,
      code: "UNKNOWN_SIGNER_KEY",
      reason: `Cannot resolve Ed25519 public key for signer "${signerDid}"`,
      signerDid,
      originatorDid: envelope.originatorDid,
    };
  }

  const { signature, ...unsigned } = envelope;
  const payload = canonicalProvenancePayload(unsigned);
  const sigBytes = Buffer.from(signature.slice("ed25519:".length), "base64");

  let sigValid = false;
  try {
    sigValid = cryptoVerify(null, Buffer.from(payload, "utf-8"), resolvedKey, sigBytes);
  } catch {
    sigValid = false;
  }

  if (!sigValid) {
    return {
      valid: false,
      code: "INVALID_SIGNATURE",
      reason: `Ed25519 signature verification failed for signer "${signerDid}"`,
      signerDid,
      originatorDid: envelope.originatorDid,
    };
  }

  return {
    valid: true,
    signerDid,
    originatorDid: envelope.originatorDid,
  };
}

/**
 * Verify a `ProvenanceEnvelope` and throw `ProvenanceVerificationError` if unsigned or tampered.
 */
export function assertValidProvenanceEnvelope(
  envelope: ProvenanceEnvelope | undefined,
  content: string,
  keyResolver?: PublicKeyResolver
): { signerDid: string; originatorDid: string } {
  const result = verifyProvenanceEnvelope(envelope, content, keyResolver);
  if (!result.valid) {
    throw new ProvenanceVerificationError(
      result.code ?? "INVALID_SIGNATURE",
      result.reason ?? "Provenance verification failed"
    );
  }
  return {
    signerDid: result.signerDid!,
    originatorDid: result.originatorDid!,
  };
}
