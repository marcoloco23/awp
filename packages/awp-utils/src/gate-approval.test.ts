import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approvalPaths,
  ApproverKeyError,
  createApproverKey,
  grantProblem,
  issueGrant,
  listGrants,
  loadTrustAnchor,
  policySignatureProblem,
  readGrant,
  retireGrant,
  signPolicy,
  unlockApproverKey,
  type Grant,
  type GrantBody,
} from "./gate-approval.js";

/** Assembled at run time: no literal in this file looks like a credential */
const PASS = ["correct", "horse", "battery"].join(" ");
const OTHER = ["staple", "another", "phrase"].join(" ");
const NOW = new Date("2026-03-01T12:00:00Z");
const NO_SYSTEM = { AWP_GATE_TRUST_FILE: "/nonexistent/awp-gate-approver.json" };

let fleet: string;

const body = (over: Partial<GrantBody> = {}): GrantBody => ({
  v: 1,
  grantId: "grant-aa11bb22",
  approvalId: "approval:gate-aa11bb22",
  scope: "once",
  digest: "d".repeat(64),
  session: "s1",
  harness: "claude-code",
  issuedAt: NOW.toISOString(),
  notAfter: new Date(NOW.getTime() + 3_600_000).toISOString(),
  decidedBy: "user:owner",
  decidedVia: "cli",
  ...over,
});

beforeEach(async () => {
  fleet = await mkdtemp(join(tmpdir(), "awp-gate-key-"));
});
afterEach(async () => {
  await rm(fleet, { recursive: true, force: true });
});

describe("approver key", () => {
  it("stores the private key only encrypted, and unlocks it with the passphrase alone", async () => {
    const trusted = createApproverKey(fleet, PASS, { now: NOW });
    const stored = await readFile(approvalPaths(fleet).key, "utf-8");
    expect(stored).not.toContain(PASS);
    expect(JSON.parse(stored)).toMatchObject({
      keyId: trusted.keyId,
      kdf: { name: "scrypt", N: 32768 },
      cipher: { name: "aes-256-gcm" },
    });
    expect(unlockApproverKey(fleet, PASS).keyId).toBe(trusted.keyId);
    expect(() => unlockApproverKey(fleet, OTHER)).toThrow(ApproverKeyError);
    expect(() => unlockApproverKey(fleet, "")).toThrow("Wrong passphrase");
  });

  it("refuses a short passphrase and reports a missing key", () => {
    expect(() => createApproverKey(fleet, "short")).toThrow("at least 12 characters");
    expect(() => unlockApproverKey(fleet, PASS)).toThrow("There is no approver key");
  });

  it("trusts the system file over the copy in the fleet workspace, and nothing when it is unreadable", async () => {
    const mine = createApproverKey(fleet, PASS, { now: NOW });
    expect(loadTrustAnchor(fleet, NO_SYSTEM)).toMatchObject({ source: "fleet", key: mine });

    const system = join(fleet, "system-trust.json");
    await writeFile(system, await readFile(approvalPaths(fleet).trust, "utf-8"));
    // A session replaces the key in the fleet workspace with its own
    const theirs = createApproverKey(fleet, OTHER, { now: NOW });
    expect(theirs.keyId).not.toBe(mine.keyId);
    const anchor = loadTrustAnchor(fleet, { AWP_GATE_TRUST_FILE: system });
    expect(anchor).toMatchObject({ source: "system", key: { keyId: mine.keyId } });

    await writeFile(system, "{ not json");
    expect(loadTrustAnchor(fleet, { AWP_GATE_TRUST_FILE: system })).toBeUndefined();
    // A public key under a key id that is not its own
    await writeFile(system, JSON.stringify({ ...theirs, keyId: mine.keyId }));
    expect(loadTrustAnchor(fleet, { AWP_GATE_TRUST_FILE: system })).toBeUndefined();
  });
});

describe("grants", () => {
  it("accepts a grant signed with the trusted key, within its time", () => {
    createApproverKey(fleet, PASS, { now: NOW });
    const grant = issueGrant(fleet, unlockApproverKey(fleet, PASS), body());
    const anchor = loadTrustAnchor(fleet, NO_SYSTEM);
    expect(grantProblem(grant, anchor, NOW)).toBeUndefined();
    expect(readGrant(fleet, "grant-aa11bb22")).toEqual(grant);
    expect(listGrants(fleet).map((g) => g.grant?.grantId)).toEqual(["grant-aa11bb22"]);
  });

  /** Every row is a grant somebody changed after it was signed, or made up */
  const TAMPERED: [string, (g: Grant) => unknown, string][] = [
    ["another digest", (g) => ({ ...g, digest: "e".repeat(64) }), "signature does not verify"],
    [
      "a wider scope",
      (g) => ({ ...g, scope: "repo", repoId: "git:x" }),
      "signature does not verify",
    ],
    [
      "a later expiry",
      (g) => ({ ...g, notAfter: "2026-03-02T00:00:00.000Z" }),
      "signature does not verify",
    ],
    ["another session", (g) => ({ ...g, session: "s2" }), "signature does not verify"],
    [
      "another approval",
      (g) => ({ ...g, approvalId: "approval:gate-ffffffff" }),
      "signature does not verify",
    ],
    ["an added field", (g) => ({ ...g, class: "cloud-prod" }), "signature does not verify"],
    ["no signature", ({ signature: _s, ...g }) => g, "not signed"],
    ["an empty signature", (g) => ({ ...g, signature: "" }), "signature does not verify"],
    [
      "a signature that is not base64",
      (g) => ({ ...g, signature: "!!!" }),
      "signature does not verify",
    ],
    ["another key id", (g) => ({ ...g, keyId: "0".repeat(16) }), "signed with another key"],
    ["no grant at all", () => undefined, "not a grant"],
    ["a string", () => "approved", "not a grant"],
  ];
  for (const [what, change, problem] of TAMPERED) {
    it(`rejects a grant with ${what}`, () => {
      createApproverKey(fleet, PASS, { now: NOW });
      const grant = issueGrant(fleet, unlockApproverKey(fleet, PASS), body());
      const anchor = loadTrustAnchor(fleet, NO_SYSTEM);
      expect(grantProblem(change(grant) as Grant, anchor, NOW)).toContain(problem);
    });
  }

  it("rejects a grant signed with a key the gate does not trust", async () => {
    createApproverKey(fleet, PASS, { now: NOW });
    const system = join(fleet, "system-trust.json");
    await writeFile(system, await readFile(approvalPaths(fleet).trust, "utf-8"));
    // The session makes its own key and signs its own grant with it
    createApproverKey(fleet, OTHER, { now: NOW });
    const forged = issueGrant(fleet, unlockApproverKey(fleet, OTHER), body());
    const anchor = loadTrustAnchor(fleet, { AWP_GATE_TRUST_FILE: system });
    expect(grantProblem(forged, anchor, NOW)).toContain("signed with another key");
    expect(grantProblem(forged, undefined, NOW)).toBe("no trusted approver key");
  });

  it("rejects a grant that has run out, lasts over a day, or comes from the future", () => {
    createApproverKey(fleet, PASS, { now: NOW });
    const key = unlockApproverKey(fleet, PASS);
    const anchor = loadTrustAnchor(fleet, NO_SYSTEM);
    const at = (ms: number): string => new Date(NOW.getTime() + ms).toISOString();
    const grant = issueGrant(fleet, key, body());
    expect(grantProblem(grant, anchor, new Date(at(3_600_000)))).toBe("expired");
    expect(grantProblem(grant, anchor, new Date(at(3_599_000)))).toBeUndefined();
    const long = issueGrant(fleet, key, body({ notAfter: at(25 * 3_600_000) }));
    expect(grantProblem(long, anchor, NOW)).toBe("valid for longer than 24 hours");
    // The clock was set back by an hour after the grant was issued
    expect(grantProblem(grant, anchor, new Date(at(-3_600_000)))).toBe("issued in the future");
    expect(grantProblem(grant, anchor, new Date(at(-240_000)))).toBeUndefined();
  });

  it("no longer accepts grants of a key that was replaced", () => {
    const first = createApproverKey(fleet, PASS, { now: NOW });
    const old = issueGrant(fleet, unlockApproverKey(fleet, PASS), body());
    const second = createApproverKey(fleet, OTHER, { now: NOW, replaces: [first.keyId] });
    const anchor = loadTrustAnchor(fleet, NO_SYSTEM);
    expect(anchor?.key).toMatchObject({ keyId: second.keyId, replaces: [first.keyId] });
    expect(grantProblem(old, anchor, NOW)).toContain("signed with another key");
    const fresh = issueGrant(fleet, unlockApproverKey(fleet, OTHER), body({ grantId: "grant-2" }));
    expect(grantProblem(fresh, anchor, NOW)).toBeUndefined();
    expect(() => unlockApproverKey(fleet, PASS)).toThrow("Wrong passphrase");
  });

  it("takes a grant out of use and refuses ids that are paths", () => {
    createApproverKey(fleet, PASS, { now: NOW });
    issueGrant(fleet, unlockApproverKey(fleet, PASS), body());
    expect(retireGrant(fleet, "../approver-key")).toBe(false);
    expect(readGrant(fleet, "../approver")).toBeUndefined();
    expect(retireGrant(fleet, "grant-aa11bb22")).toBe(true);
    expect(readGrant(fleet, "grant-aa11bb22")).toBeUndefined();
    expect(listGrants(fleet)).toEqual([]);
    expect(retireGrant(fleet, "grant-aa11bb22")).toBe(false);
  });
});

describe("policy signature", () => {
  const policy = { id: "policy:fleet", gate: { modes: { "cloud-prod": "enforce" } } };

  it("holds for the signed policy whatever the order of its keys, and breaks on any change", () => {
    createApproverKey(fleet, PASS, { now: NOW });
    const anchor = loadTrustAnchor(fleet, NO_SYSTEM);
    expect(policySignatureProblem(fleet, policy, anchor)).toBe("the policy is not signed");
    signPolicy(fleet, unlockApproverKey(fleet, PASS), policy, NOW);
    expect(policySignatureProblem(fleet, policy, anchor)).toBeUndefined();
    expect(
      policySignatureProblem(fleet, { gate: policy.gate, id: policy.id }, anchor)
    ).toBeUndefined();
    expect(
      policySignatureProblem(
        fleet,
        { ...policy, gate: { modes: { "cloud-prod": "shadow" } } },
        anchor
      )
    ).toBe("the policy was changed after it was signed");
    expect(policySignatureProblem(fleet, policy, undefined)).toBe("no trusted approver key");
  });

  it("does not accept a signature file that was edited or made with another key", async () => {
    createApproverKey(fleet, PASS, { now: NOW });
    const anchor = loadTrustAnchor(fleet, NO_SYSTEM);
    const signed = signPolicy(fleet, unlockApproverKey(fleet, PASS), policy, NOW);
    const changed = { ...policy, gate: { modes: {} } };
    const { policySha256 } = await import("./gate-approval.js");
    // The hash is replaced by that of the changed policy; the signature no longer fits
    await writeFile(
      approvalPaths(fleet).policySignature,
      JSON.stringify({ ...signed, policySha256: policySha256(changed) })
    );
    expect(policySignatureProblem(fleet, changed, anchor)).toBe(
      "the policy signature does not verify"
    );
    await writeFile(
      approvalPaths(fleet).policySignature,
      JSON.stringify({ ...signed, keyId: "x" })
    );
    expect(policySignatureProblem(fleet, policy, anchor)).toBe(
      "the policy is signed with another key"
    );
  });
});
