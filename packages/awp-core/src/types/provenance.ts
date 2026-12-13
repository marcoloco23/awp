/**
 * Trust tier classifying the provenance origin of an artifact or message.
 * - `"system"`: authoritative runtime/constitution data from the governance substrate
 * - `"org_peer"`: signed content originated within the same OGP organization
 * - `"external_untrusted"`: external or cross-boundary untrusted data
 */
export type TrustTier = "system" | "org_peer" | "external_untrusted";

/**
 * OGP-scoped stigmergic blackboard channel categories.
 */
export type BlackboardChannelKind =
  | "team"
  | "division"
  | "escalation"
  | "shared-artifacts";

/**
 * Cryptographically signed provenance envelope attached to blackboard artifacts
 * and inter-agent messages to prevent origin laundering across proxy chains.
 */
export interface ProvenanceEnvelope {
  /** Original author DID (preserved immutably across relay hops) */
  originatorDid: string;
  /** Accountable human principal of the originator, when known */
  humanOwner?: string;
  /** Ordered DIDs through which the content propagated (index 0 = originatorDid) */
  delegationChain: string[];
  /** Number of relay hops since origination (0 = original emission) */
  hopCount: number;
  /** Structural trust tier used by the prompt compiler */
  trustTier: TrustTier;
  /** SHA-256 hex digest of the canonical content body */
  contentHash: string;
  /** Ed25519 signature over canonical envelope payload (`ed25519:<base64>`) */
  signature?: string;
  /** ISO 8601 signing timestamp */
  signedAt?: string;
}
