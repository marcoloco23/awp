import { randomUUID, type KeyObject } from "node:crypto";
import {
  AWP_VERSION,
  BLACKBOARD_CHANNELS,
  SMP_VERSION,
  type ArtifactFrontmatter,
  type BlackboardChannelKind,
  type ProvenanceEnvelope,
  type TrustTier,
} from "@agent-workspace/core";
import {
  AgentKeyRegistry,
  assertValidProvenanceEnvelope,
  buildOrgTree,
  extendProvenanceEnvelope,
  getAncestors,
  ProvenanceVerificationError,
  signProvenanceEnvelope,
  type PublicKeyResolver,
} from "@agent-workspace/utils";
import type {
  ArtifactRecord,
  MessageContentType,
  MessageRecord,
  SocietyStore,
} from "./types.js";

// ============================================================================
// Blackboard Channel Configuration & Types
// ============================================================================

/**
 * Per-channel capacity, TTL, and worker view budget settings.
 */
export interface BlackboardChannelPolicy {
  /** Hard upper bound on active items retained in a `(scope, channel)` bucket */
  maxItems: number;
  /** Default TTL duration in milliseconds applied when caller omits `ttlMs` */
  defaultTtlMs: number;
}

/**
 * Configuration options for constructing a `StigmergicBlackboard`.
 */
export interface StigmergicBlackboardOptions {
  /** Backing unified `SocietyStore` */
  store: SocietyStore;
  /** Optional Ed25519 key registry for signing and read verification */
  keyRegistry?: AgentKeyRegistry;
  /** Optional custom public key resolver (merged with `keyRegistry` and self-verifying `did:key`) */
  publicKeyResolver?: PublicKeyResolver;
  /** Per-channel overrides for `maxItems` and `defaultTtlMs` */
  channels?: Partial<Record<BlackboardChannelKind, Partial<BlackboardChannelPolicy>>>;
  /** Default worker-facing view token budget (default: 3000, bounded within 2K-4K tokens) */
  defaultViewMaxTokens?: number;
  /** Hard upper ceiling on worker-facing view tokens (default: 4000) */
  hardViewMaxTokens?: number;
  /** Maximum characters included per item snippet in bounded views (default: 800) */
  maxItemSnippetChars?: number;
  /** Injectable clock for deterministic TTL & compaction tests */
  now?: () => Date;
}

/**
 * Default channel policies for the 4 OGP-scoped blackboard channels.
 */
export const DEFAULT_BLACKBOARD_CHANNEL_POLICIES: Record<
  BlackboardChannelKind,
  BlackboardChannelPolicy
> = {
  team: { maxItems: 50, defaultTtlMs: 24 * 60 * 60 * 1000 },
  division: { maxItems: 50, defaultTtlMs: 72 * 60 * 60 * 1000 },
  escalation: { maxItems: 25, defaultTtlMs: 48 * 60 * 60 * 1000 },
  "shared-artifacts": { maxItems: 100, defaultTtlMs: 7 * 24 * 60 * 60 * 1000 },
};

/**
 * Input for publishing a signed artifact onto an OGP-scoped blackboard channel.
 */
export interface PublishBlackboardArtifactInput {
  slug: string;
  title?: string;
  body: string;
  /** OGP scope identifier (e.g., `"org:platform-team"`, `"org:engineering"`, `"society"`) */
  scope: string;
  /** Blackboard channel kind (`"team" | "division" | "escalation" | "shared-artifacts"`) */
  channel: BlackboardChannelKind;
  originatorDid: string;
  humanOwner?: string;
  delegationChain?: string[];
  hopCount?: number;
  trustTier: TrustTier;
  tags?: string[];
  confidence?: number;
  message?: string;
  /** Optional explicit TTL duration in ms (overrides channel default) */
  ttlMs?: number;
  /** Signer private key (optional when registered in `keyRegistry`) */
  privateKey?: KeyObject | string;
}

/**
 * Input for posting a signed inter-agent message onto an OGP-scoped blackboard channel.
 */
export interface PostBlackboardMessageInput {
  id?: string;
  scope: string;
  channel: BlackboardChannelKind;
  senderDid: string;
  recipientDid?: string;
  body: string;
  contentType?: MessageContentType;
  originatorDid?: string;
  humanOwner?: string;
  delegationChain?: string[];
  hopCount?: number;
  maxHops?: number;
  trustTier: TrustTier;
  ttlMs?: number;
  metadata?: Record<string, unknown>;
  /** Signer private key (optional when registered in `keyRegistry`) */
  privateKey?: KeyObject | string;
}

/**
 * Input for relaying an existing blackboard message across another hop while
 * preserving `originatorDid`, `humanOwner`, full `delegationChain`, and monotonic `trustTier`.
 */
export interface RelayBlackboardMessageInput {
  id?: string;
  scope?: string;
  channel?: BlackboardChannelKind;
  relayDid: string;
  recipientDid?: string;
  /** Relayed (or transformed) body content */
  body: string;
  contentType?: MessageContentType;
  /** Requested trust tier (clamped monotonically to never exceed origin trustTier) */
  trustTier?: TrustTier;
  maxHops?: number;
  ttlMs?: number;
  metadata?: Record<string, unknown>;
  /** Relay signer private key (optional when registered in `keyRegistry`) */
  privateKey?: KeyObject | string;
}

/**
 * A single verified item returned inside a bounded worker-facing `BlackboardView`.
 */
export interface BlackboardViewItem {
  kind: "artifact" | "message";
  id: string;
  scope: string;
  channel: BlackboardChannelKind;
  title?: string;
  snippet: string;
  truncatedSnippet: boolean;
  timestamp: string;
  ttlExpiresAt?: string;
  envelope: ProvenanceEnvelope;
}

/**
 * Options for reading a bounded worker-facing view of one or more OGP-scoped channels.
 */
export interface BlackboardViewOptions {
  /** Single scope/channel target, or omit when passing `targets` */
  scope?: string;
  channel?: BlackboardChannelKind;
  /** Multiple `(scope, channel)` buckets to merge into one bounded view */
  targets?: Array<{ scope: string; channel: BlackboardChannelKind }>;
  /** Include artifacts (default: true) */
  includeArtifacts?: boolean;
  /** Include messages (default: true) */
  includeMessages?: boolean;
  /** Target token budget (clamped to `hardViewMaxTokens`, default ~3000) */
  maxTokens?: number;
  /** Maximum items returned before token truncation */
  maxItems?: number;
}

/**
 * Bounded worker-facing blackboard view (~2-4K tokens) ready for prompt compilation.
 */
export interface BlackboardView {
  items: BlackboardViewItem[];
  estimatedTokens: number;
  maxTokens: number;
  truncated: boolean;
  totalAvailable: number;
  generatedAt: string;
}

/**
 * Summary of a deterministic blackboard compaction pass.
 */
export interface BlackboardCompactionResult {
  expiredArtifacts: number;
  expiredMessages: number;
  evictedArtifactSlugs: string[];
  evictedMessageIds: string[];
}

// ============================================================================
// Internal Helpers
// ============================================================================

const VALID_CHANNELS = new Set<string>(BLACKBOARD_CHANNELS);

/**
 * Deterministic conservative token estimator (~4 characters per token).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function assertValidChannel(channel: string): asserts channel is BlackboardChannelKind {
  if (!VALID_CHANNELS.has(channel)) {
    throw new Error(
      `Invalid blackboard channel "${channel}". Expected one of: ${BLACKBOARD_CHANNELS.join(", ")}`
    );
  }
}

function isExpired(ttlExpiresAt: string | undefined, nowMs: number): boolean {
  if (!ttlExpiresAt) return false;
  return new Date(ttlExpiresAt).getTime() <= nowMs;
}

function buildMessageEnvelopeFromRecord(msg: MessageRecord): ProvenanceEnvelope | undefined {
  if (msg.envelope) return msg.envelope;
  if (!msg.signature || !msg.contentHash) return undefined;
  return {
    originatorDid: msg.originatorDid,
    ...(msg.humanOwner !== undefined ? { humanOwner: msg.humanOwner } : {}),
    delegationChain: msg.delegationChain,
    hopCount: msg.hopCount,
    trustTier: msg.trustTier,
    contentHash: msg.contentHash,
    signature: msg.signature,
    signedAt: msg.createdAt,
  };
}

// ============================================================================
// StigmergicBlackboard
// ============================================================================

/**
 * OGP-scoped stigmergic blackboard over `SocietyStore` enforcing:
 * - Scoped channels (`team`, `division`, `escalation`, `shared-artifacts`)
 * - Ed25519-signed `ProvenanceEnvelope` on every write and verified on every read
 * - Hard `maxItems`, TTL expiry, and deterministic compaction
 * - Bounded worker-facing views (`<= 2-4K` tokens) for Phase 4 fleet execution
 */
export class StigmergicBlackboard {
  private readonly store: SocietyStore;
  private readonly keyRegistry: AgentKeyRegistry;
  private readonly customResolver?: PublicKeyResolver;
  private readonly policies: Record<BlackboardChannelKind, BlackboardChannelPolicy>;
  private readonly defaultViewMaxTokens: number;
  private readonly hardViewMaxTokens: number;
  private readonly maxItemSnippetChars: number;
  private readonly now: () => Date;

  constructor(options: StigmergicBlackboardOptions) {
    this.store = options.store;
    this.keyRegistry = options.keyRegistry ?? new AgentKeyRegistry();
    this.customResolver = options.publicKeyResolver;
    this.defaultViewMaxTokens = options.defaultViewMaxTokens ?? 3000;
    this.hardViewMaxTokens = options.hardViewMaxTokens ?? 4000;
    this.maxItemSnippetChars = options.maxItemSnippetChars ?? 800;
    this.now = options.now ?? (() => new Date());

    this.policies = {
      team: { ...DEFAULT_BLACKBOARD_CHANNEL_POLICIES.team, ...options.channels?.team },
      division: { ...DEFAULT_BLACKBOARD_CHANNEL_POLICIES.division, ...options.channels?.division },
      escalation: {
        ...DEFAULT_BLACKBOARD_CHANNEL_POLICIES.escalation,
        ...options.channels?.escalation,
      },
      "shared-artifacts": {
        ...DEFAULT_BLACKBOARD_CHANNEL_POLICIES["shared-artifacts"],
        ...options.channels?.["shared-artifacts"],
      },
    };
  }

  /** Return the active `AgentKeyRegistry` bound to this blackboard. */
  getKeyRegistry(): AgentKeyRegistry {
    return this.keyRegistry;
  }

  /** Return the configured policy (`maxItems`, `defaultTtlMs`) for a channel kind. */
  getChannelPolicy(channel: BlackboardChannelKind): BlackboardChannelPolicy {
    return { ...this.policies[channel] };
  }

  private resolveKey: PublicKeyResolver = (did: string) => {
    if (this.customResolver) {
      const resolved = this.customResolver(did);
      if (resolved) return resolved;
    }
    return this.keyRegistry.resolvePublicKey(did);
  };

  private resolveSignerPrivateKey(
    signerDid: string,
    explicitKey?: KeyObject | string
  ): KeyObject | string {
    if (explicitKey) return explicitKey;
    const registered = this.keyRegistry.getPrivateKey(signerDid);
    if (!registered) {
      throw new ProvenanceVerificationError(
        "UNSIGNED",
        `No Ed25519 private key provided or registered for signer "${signerDid}"`
      );
    }
    return registered;
  }

  private async verifyOrLogAndThrow(
    envelope: ProvenanceEnvelope | undefined,
    content: string,
    itemRef: string
  ): Promise<ProvenanceEnvelope> {
    try {
      assertValidProvenanceEnvelope(envelope, content, this.resolveKey);
      return envelope!;
    } catch (err) {
      const code = err instanceof ProvenanceVerificationError ? err.code : "INVALID_SIGNATURE";
      const reason = err instanceof Error ? err.message : String(err);
      await this.store.events.append({
        type: "PROVENANCE_VERIFICATION_FAILED",
        actorDid: envelope?.originatorDid ?? "unknown",
        timestamp: this.now().toISOString(),
        payload: { itemRef, code, reason },
      });
      throw err;
    }
  }

  /**
   * Resolve the OGP-scoped `(scope, channel)` buckets visible to an agent in `orgId`:
   * its own `team`, parent `division`s, `escalation`, and `shared-artifacts`.
   */
  async resolveVisibleTargets(
    orgId: string
  ): Promise<Array<{ scope: string; channel: BlackboardChannelKind }>> {
    const normalizedOrgId = orgId.startsWith("org:") ? orgId : `org:${orgId}`;
    const allOrgs = await this.store.orgs.list();
    const tree = buildOrgTree(allOrgs.map((o) => o.frontmatter));
    const unit = tree.byId.get(normalizedOrgId);
    const ancestors = unit ? getAncestors(tree, normalizedOrgId) : [];

    const targets: Array<{ scope: string; channel: BlackboardChannelKind }> = [
      { scope: normalizedOrgId, channel: "team" },
      { scope: normalizedOrgId, channel: "escalation" },
      { scope: normalizedOrgId, channel: "shared-artifacts" },
    ];

    for (const anc of ancestors) {
      if (anc.kind === "division") {
        targets.push({ scope: anc.id, channel: "division" });
      }
      targets.push({ scope: anc.id, channel: "escalation" });
      targets.push({ scope: anc.id, channel: "shared-artifacts" });
    }

    // Deduplicate preserving priority order
    const seen = new Set<string>();
    return targets.filter((t) => {
      const key = `${t.scope}::${t.channel}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * Publish a knowledge artifact onto an OGP-scoped blackboard channel with an
   * Ed25519-signed `ProvenanceEnvelope`, TTL expiry, and hard `maxItems` compaction.
   */
  async publishArtifact(input: PublishBlackboardArtifactInput): Promise<ArtifactRecord> {
    assertValidChannel(input.channel);
    const now = this.now();
    const nowIso = now.toISOString();
    const policy = this.policies[input.channel];
    const ttlMs = input.ttlMs ?? policy.defaultTtlMs;
    const ttlExpiresAt = ttlMs > 0 ? new Date(now.getTime() + ttlMs).toISOString() : undefined;

    const chain =
      input.delegationChain && input.delegationChain.length > 0
        ? [...input.delegationChain]
        : [input.originatorDid];
    const signerDid = chain[chain.length - 1];
    const privateKey = this.resolveSignerPrivateKey(signerDid, input.privateKey);

    const envelope = signProvenanceEnvelope(
      {
        originatorDid: input.originatorDid,
        humanOwner: input.humanOwner,
        delegationChain: chain,
        hopCount: input.hopCount ?? chain.length - 1,
        trustTier: input.trustTier,
        content: input.body,
        signedAt: nowIso,
      },
      privateKey
    );

    const existing = await this.store.artifacts.get(input.slug);
    const nextVersion = existing ? (existing.frontmatter.version || 1) + 1 : 1;
    const authors = existing ? [...existing.frontmatter.authors] : [];
    if (!authors.includes(input.originatorDid)) {
      authors.push(input.originatorDid);
    }

    const frontmatter: ArtifactFrontmatter = {
      awp: AWP_VERSION,
      smp: SMP_VERSION,
      type: "knowledge-artifact",
      id: `artifact:${input.slug}`,
      title: input.title ?? existing?.frontmatter.title ?? input.slug,
      authors,
      version: nextVersion,
      ...(input.confidence !== undefined
        ? { confidence: input.confidence }
        : existing?.frontmatter.confidence !== undefined
          ? { confidence: existing.frontmatter.confidence }
          : {}),
      ...(input.tags ? { tags: input.tags } : existing?.frontmatter.tags ? { tags: existing.frontmatter.tags } : {}),
      created: existing?.frontmatter.created ?? nowIso,
      lastModified: nowIso,
      modifiedBy: signerDid,
      provenance: [
        ...(existing?.frontmatter.provenance ?? []),
        {
          agent: signerDid,
          action: existing ? "updated" : "created",
          timestamp: nowIso,
          ...(input.message ? { message: input.message } : {}),
          ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
        },
      ],
    };

    const record: ArtifactRecord = {
      slug: input.slug,
      frontmatter,
      body: input.body,
      scope: input.scope,
      channel: input.channel,
      ttlExpiresAt,
      retracted: false,
      envelope,
      updatedAt: nowIso,
    };

    await this.store.artifacts.upsert(record);
    await this.compactBucket(input.scope, input.channel);

    await this.store.events.append({
      type: "BLACKBOARD_ARTIFACT_PUBLISHED",
      actorDid: signerDid,
      timestamp: nowIso,
      payload: {
        slug: record.slug,
        scope: input.scope,
        channel: input.channel,
        originatorDid: envelope.originatorDid,
        hopCount: envelope.hopCount,
        trustTier: envelope.trustTier,
        contentHash: envelope.contentHash,
        ttlExpiresAt,
      },
    });

    return record;
  }

  /**
   * Post an inter-agent message onto an OGP-scoped blackboard channel with an
   * Ed25519-signed `ProvenanceEnvelope`, TTL expiry, and hard `maxItems` compaction.
   */
  async postMessage(input: PostBlackboardMessageInput): Promise<MessageRecord> {
    assertValidChannel(input.channel);
    const now = this.now();
    const nowIso = now.toISOString();
    const policy = this.policies[input.channel];
    const ttlMs = input.ttlMs ?? policy.defaultTtlMs;
    const ttlExpiresAt = ttlMs > 0 ? new Date(now.getTime() + ttlMs).toISOString() : undefined;

    const originatorDid = input.originatorDid ?? input.senderDid;
    const delegationChain =
      input.delegationChain && input.delegationChain.length > 0
        ? [...input.delegationChain]
        : originatorDid === input.senderDid
          ? [originatorDid]
          : [originatorDid, input.senderDid];

    const signerDid = delegationChain[delegationChain.length - 1];
    const privateKey = this.resolveSignerPrivateKey(signerDid, input.privateKey);

    const envelope = signProvenanceEnvelope(
      {
        originatorDid,
        humanOwner: input.humanOwner,
        delegationChain,
        hopCount: input.hopCount ?? delegationChain.length - 1,
        trustTier: input.trustTier,
        content: input.body,
        signedAt: nowIso,
      },
      privateKey
    );

    const record: MessageRecord = {
      id: input.id ?? `msg:${randomUUID()}`,
      channel: input.channel,
      scope: input.scope,
      senderDid: input.senderDid,
      ...(input.recipientDid ? { recipientDid: input.recipientDid } : {}),
      body: input.body,
      contentType: input.contentType ?? "text",
      hopCount: envelope.hopCount,
      ...(input.maxHops !== undefined ? { maxHops: input.maxHops } : {}),
      originatorDid: envelope.originatorDid,
      ...(envelope.humanOwner ? { humanOwner: envelope.humanOwner } : {}),
      delegationChain: envelope.delegationChain,
      trustTier: envelope.trustTier,
      contentHash: envelope.contentHash,
      signature: envelope.signature,
      envelope,
      ttlExpiresAt,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: nowIso,
    };

    await this.store.messages.append(record);
    await this.compactBucket(input.scope, input.channel);

    await this.store.events.append({
      type: "BLACKBOARD_MESSAGE_POSTED",
      actorDid: input.senderDid,
      timestamp: nowIso,
      payload: {
        messageId: record.id,
        scope: input.scope,
        channel: input.channel,
        originatorDid: envelope.originatorDid,
        hopCount: envelope.hopCount,
        trustTier: envelope.trustTier,
        contentHash: envelope.contentHash,
      },
    });

    return record;
  }

  /**
   * Relay an existing signed blackboard message across another hop.
   * First verifies the incoming message's Ed25519 envelope, then extends the
   * provenance chain preserving `originatorDid`, `humanOwner`, prior hops, and
   * monotonically clamped `trustTier` (preventing proxy-chain origin laundering).
   */
  async relayMessage(
    original: MessageRecord,
    input: RelayBlackboardMessageInput
  ): Promise<MessageRecord> {
    const incomingEnvelope = await this.verifyOrLogAndThrow(
      buildMessageEnvelopeFromRecord(original),
      original.body,
      `message:${original.id}`
    );

    const targetChannel = input.channel ?? (original.channel as BlackboardChannelKind);
    assertValidChannel(targetChannel);
    const targetScope = input.scope ?? original.scope ?? "society";

    const now = this.now();
    const nowIso = now.toISOString();
    const policy = this.policies[targetChannel];
    const ttlMs = input.ttlMs ?? policy.defaultTtlMs;
    const ttlExpiresAt = ttlMs > 0 ? new Date(now.getTime() + ttlMs).toISOString() : undefined;

    const relayPrivateKey = this.resolveSignerPrivateKey(input.relayDid, input.privateKey);
    const relayedEnvelope = extendProvenanceEnvelope(
      incomingEnvelope,
      {
        relayDid: input.relayDid,
        content: input.body,
        trustTier: input.trustTier,
        signedAt: nowIso,
      },
      relayPrivateKey
    );

    const record: MessageRecord = {
      id: input.id ?? `msg:${randomUUID()}`,
      channel: targetChannel,
      scope: targetScope,
      senderDid: input.relayDid,
      ...(input.recipientDid ? { recipientDid: input.recipientDid } : {}),
      body: input.body,
      contentType: input.contentType ?? original.contentType ?? "text",
      hopCount: relayedEnvelope.hopCount,
      ...(input.maxHops !== undefined
        ? { maxHops: input.maxHops }
        : original.maxHops !== undefined
          ? { maxHops: original.maxHops }
          : {}),
      originatorDid: relayedEnvelope.originatorDid,
      ...(relayedEnvelope.humanOwner ? { humanOwner: relayedEnvelope.humanOwner } : {}),
      delegationChain: relayedEnvelope.delegationChain,
      trustTier: relayedEnvelope.trustTier,
      contentHash: relayedEnvelope.contentHash,
      signature: relayedEnvelope.signature,
      envelope: relayedEnvelope,
      ttlExpiresAt,
      metadata: {
        ...(input.metadata ?? {}),
        relayedFromId: original.id,
      },
      createdAt: nowIso,
    };

    await this.store.messages.append(record);
    await this.compactBucket(targetScope, targetChannel);

    await this.store.events.append({
      type: "BLACKBOARD_MESSAGE_RELAYED",
      actorDid: input.relayDid,
      timestamp: nowIso,
      payload: {
        messageId: record.id,
        relayedFromId: original.id,
        scope: targetScope,
        channel: targetChannel,
        originatorDid: relayedEnvelope.originatorDid,
        hopCount: relayedEnvelope.hopCount,
        delegationChain: relayedEnvelope.delegationChain,
        trustTier: relayedEnvelope.trustTier,
      },
    });

    return record;
  }

  /**
   * Read an artifact by slug, enforcing TTL expiry and Ed25519 provenance verification.
   * Rejects unsigned or tampered envelopes by throwing `ProvenanceVerificationError`.
   */
  async readArtifact(slug: string): Promise<ArtifactRecord | null> {
    const record = await this.store.artifacts.get(slug);
    if (!record || record.retracted) return null;

    if (isExpired(record.ttlExpiresAt, this.now().getTime())) {
      await this.store.artifacts.delete(slug);
      return null;
    }

    await this.verifyOrLogAndThrow(record.envelope, record.body, `artifact:${slug}`);
    return record;
  }

  /**
   * Read a message by ID, enforcing TTL expiry and Ed25519 provenance verification.
   * Rejects unsigned or tampered envelopes by throwing `ProvenanceVerificationError`.
   */
  async readMessage(id: string): Promise<MessageRecord | null> {
    const record = await this.store.messages.get(id);
    if (!record) return null;

    if (isExpired(record.ttlExpiresAt, this.now().getTime())) {
      await this.store.messages.delete(id);
      return null;
    }

    await this.verifyOrLogAndThrow(
      buildMessageEnvelopeFromRecord(record),
      record.body,
      `message:${id}`
    );
    return record;
  }

  /**
   * Bounded worker-facing read path (~2-4K tokens per view).
   * Verifies every non-expired, non-retracted item's signed `ProvenanceEnvelope`
   * (throwing `ProvenanceVerificationError` on any unsigned or tampered item) and
   * packs newest items first up to `maxTokens`.
   */
  async readChannelView(options: BlackboardViewOptions): Promise<BlackboardView> {
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const maxTokens = Math.min(
      options.maxTokens ?? this.defaultViewMaxTokens,
      this.hardViewMaxTokens
    );
    const includeArtifacts = options.includeArtifacts !== false;
    const includeMessages = options.includeMessages !== false;

    const targets: Array<{ scope: string; channel: BlackboardChannelKind }> =
      options.targets && options.targets.length > 0
        ? options.targets
        : options.scope && options.channel
          ? [{ scope: options.scope, channel: options.channel }]
          : [];

    if (targets.length === 0) {
      throw new Error("readChannelView requires either (scope + channel) or non-empty targets");
    }

    const candidates: BlackboardViewItem[] = [];

    for (const target of targets) {
      assertValidChannel(target.channel);

      if (includeArtifacts) {
        const artifacts = await this.store.artifacts.list({
          scope: target.scope,
          channel: target.channel,
          includeRetracted: false,
        });
        for (const art of artifacts) {
          if (isExpired(art.ttlExpiresAt, nowMs)) continue;
          const verified = await this.verifyOrLogAndThrow(
            art.envelope,
            art.body,
            `artifact:${art.slug}`
          );
          const trimmed = art.body.trim();
          const truncatedSnippet = trimmed.length > this.maxItemSnippetChars;
          const snippet = truncatedSnippet
            ? `${trimmed.slice(0, this.maxItemSnippetChars)}...`
            : trimmed;
          candidates.push({
            kind: "artifact",
            id: art.slug,
            scope: target.scope,
            channel: target.channel,
            title: art.frontmatter.title,
            snippet,
            truncatedSnippet,
            timestamp: art.updatedAt,
            ttlExpiresAt: art.ttlExpiresAt,
            envelope: verified,
          });
        }
      }

      if (includeMessages) {
        const messages = await this.store.messages.list({
          scope: target.scope,
          channel: target.channel,
        });
        for (const msg of messages) {
          if (isExpired(msg.ttlExpiresAt, nowMs)) continue;
          const verified = await this.verifyOrLogAndThrow(
            buildMessageEnvelopeFromRecord(msg),
            msg.body,
            `message:${msg.id}`
          );
          const trimmed = msg.body.trim();
          const truncatedSnippet = trimmed.length > this.maxItemSnippetChars;
          const snippet = truncatedSnippet
            ? `${trimmed.slice(0, this.maxItemSnippetChars)}...`
            : trimmed;
          candidates.push({
            kind: "message",
            id: msg.id,
            scope: target.scope,
            channel: target.channel,
            snippet,
            truncatedSnippet,
            timestamp: msg.createdAt,
            ttlExpiresAt: msg.ttlExpiresAt,
            envelope: verified,
          });
        }
      }
    }

    // Deterministic newest-first ordering (tie-break by id ascending)
    candidates.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const totalAvailable = candidates.length;
    const itemCap = options.maxItems ?? totalAvailable;
    const selected: BlackboardViewItem[] = [];
    let usedTokens = 0;
    let truncated = false;

    for (const item of candidates) {
      if (selected.length >= itemCap) {
        truncated = true;
        break;
      }

      const headerCost = estimateTokens(
        `${item.kind}:${item.id}|${item.scope}/${item.channel}|${item.envelope.originatorDid}|${item.envelope.trustTier}|${item.title ?? ""}`
      );
      const itemTokens = headerCost + estimateTokens(item.snippet) + 20;

      if (usedTokens + itemTokens > maxTokens) {
        // Fit a shortened excerpt if room remains and nothing has been added yet
        const remainingTokens = maxTokens - usedTokens - headerCost - 24;
        if (selected.length === 0 && remainingTokens >= 32) {
          const allowedChars = remainingTokens * 4;
          const shortened = `${item.snippet.slice(0, allowedChars)}...`;
          selected.push({ ...item, snippet: shortened, truncatedSnippet: true });
          usedTokens += headerCost + estimateTokens(shortened) + 20;
        }
        truncated = true;
        break;
      }

      selected.push(item);
      usedTokens += itemTokens;
    }

    return {
      items: selected,
      estimatedTokens: usedTokens,
      maxTokens,
      truncated,
      totalAvailable,
      generatedAt: nowIso,
    };
  }

  /**
   * Deterministically compact a single `(scope, channel)` bucket by pruning expired
   * items and evicting oldest overflow entries beyond `policy.maxItems`.
   */
  async compactBucket(
    scope: string,
    channel: BlackboardChannelKind
  ): Promise<BlackboardCompactionResult> {
    assertValidChannel(channel);
    const nowIso = this.now().toISOString();
    const policy = this.policies[channel];

    const expiredArtifacts = await this.store.artifacts.pruneExpired(nowIso);
    const expiredMessages = await this.store.messages.pruneExpired(nowIso);

    const evictedArtifactSlugs: string[] = [];
    const evictedMessageIds: string[] = [];

    const artifacts = await this.store.artifacts.list({
      scope,
      channel,
      includeRetracted: true,
    });
    if (artifacts.length > policy.maxItems) {
      // Deterministic eviction: oldest updatedAt first, tie-break by slug ascending
      const sorted = [...artifacts].sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
        return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
      });
      const overflow = sorted.slice(0, artifacts.length - policy.maxItems);
      for (const art of overflow) {
        await this.store.artifacts.delete(art.slug);
        evictedArtifactSlugs.push(art.slug);
      }
    }

    const messages = await this.store.messages.list({ scope, channel });
    if (messages.length > policy.maxItems) {
      // Deterministic eviction: oldest createdAt first, tie-break by id ascending
      const sorted = [...messages].sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const overflow = sorted.slice(0, messages.length - policy.maxItems);
      for (const msg of overflow) {
        await this.store.messages.delete(msg.id);
        evictedMessageIds.push(msg.id);
      }
    }

    if (
      expiredArtifacts > 0 ||
      expiredMessages > 0 ||
      evictedArtifactSlugs.length > 0 ||
      evictedMessageIds.length > 0
    ) {
      await this.store.events.append({
        type: "BLACKBOARD_COMPACTED",
        actorDid: "system:blackboard",
        timestamp: nowIso,
        payload: {
          scope,
          channel,
          maxItems: policy.maxItems,
          expiredArtifacts,
          expiredMessages,
          evictedArtifactSlugs,
          evictedMessageIds,
        },
      });
    }

    return {
      expiredArtifacts,
      expiredMessages,
      evictedArtifactSlugs,
      evictedMessageIds,
    };
  }

  /**
   * Run deterministic TTL pruning and `maxItems` compaction across every active
   * `(scope, channel)` bucket in the store.
   */
  async compactAll(): Promise<BlackboardCompactionResult> {
    const nowIso = this.now().toISOString();
    const expiredArtifacts = await this.store.artifacts.pruneExpired(nowIso);
    const expiredMessages = await this.store.messages.pruneExpired(nowIso);

    const buckets = new Set<string>();
    const allArtifacts = await this.store.artifacts.list({ includeRetracted: true });
    for (const art of allArtifacts) {
      if (art.scope && art.channel && VALID_CHANNELS.has(art.channel)) {
        buckets.add(`${art.scope}\0${art.channel}`);
      }
    }
    const allMessages = await this.store.messages.list();
    for (const msg of allMessages) {
      if (msg.scope && VALID_CHANNELS.has(msg.channel)) {
        buckets.add(`${msg.scope}\0${msg.channel}`);
      }
    }

    const evictedArtifactSlugs: string[] = [];
    const evictedMessageIds: string[] = [];

    for (const key of [...buckets].sort()) {
      const [scope, channel] = key.split("\0") as [string, BlackboardChannelKind];
      const res = await this.compactBucket(scope, channel);
      evictedArtifactSlugs.push(...res.evictedArtifactSlugs);
      evictedMessageIds.push(...res.evictedMessageIds);
    }

    return {
      expiredArtifacts,
      expiredMessages,
      evictedArtifactSlugs,
      evictedMessageIds,
    };
  }
}
