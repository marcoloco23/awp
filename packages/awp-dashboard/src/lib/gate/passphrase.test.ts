// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApproverKey } from "@agent-workspace/utils/gate-approval";
import {
  PassphraseError,
  resetPassphraseThrottle,
  unlockForDecision,
  WRONG_PASSPHRASE_DELAYS_MS,
  wrongPassphrases,
} from "./passphrase";

/** Assembled at run time: a test value only */
const PASS = ["quiet", "harbor", "copper", "fern"].join(" ");
const WRONG = ["not", "the", "one", "here"].join("-");

let root: string;
let fleet: string;
let env: NodeJS.ProcessEnv;
let clock = 0;
const now = () => clock;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "awp-dashboard-passphrase-"));
  fleet = join(root, "fleet");
  createApproverKey(fleet, PASS);
  env = { ...process.env, AWP_GATE_TRUST_FILE: join(root, "no-system-trust.json") };
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  resetPassphraseThrottle();
  clock = 1_000_000;
});

function refusal(fn: () => unknown): PassphraseError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PassphraseError);
    return err as PassphraseError;
  }
  throw new Error("expected a refusal");
}

it("unlocks the approver key with the right passphrase", () => {
  const key = unlockForDecision(fleet, PASS, { now, env });
  expect(key.keyId).toMatch(/^[0-9a-f]{16}$/);
});

it("asks for a passphrase that is missing, without counting it as a try", () => {
  for (const missing of [undefined, "", 42, null])
    expect(refusal(() => unlockForDecision(fleet, missing, { now, env })).status).toBe(401);
  // No delay was set by those
  expect(unlockForDecision(fleet, PASS, { now, env }).keyId).toBeTruthy();
});

it("waits longer after each wrong passphrase, answers 429 without trying meanwhile, and never echoes it", () => {
  const wrong = refusal(() => unlockForDecision(fleet, WRONG, { now, env }));
  expect(wrong.status).toBe(403);
  expect(wrong.message).toMatch(/^Wrong passphrase\. Nothing was changed\. The next try is taken in 1 s\. /);
  expect(wrong.message).not.toContain(WRONG);

  // Even the right one is not tried before the time: the endpoint is no oracle meanwhile
  const early = refusal(() => unlockForDecision(fleet, PASS, { now, env }));
  expect(early.status).toBe(429);
  expect(early.retryAfterSeconds).toBe(1);

  clock += WRONG_PASSPHRASE_DELAYS_MS[0];
  expect(refusal(() => unlockForDecision(fleet, WRONG, { now, env })).message).toMatch(/in 2 s\./);
  clock += 1999;
  expect(refusal(() => unlockForDecision(fleet, PASS, { now, env })).status).toBe(429);
  clock += 1;
  expect(unlockForDecision(fleet, PASS, { now, env }).keyId).toBeTruthy();
  // A right passphrase starts the count again
  expect(refusal(() => unlockForDecision(fleet, WRONG, { now, env })).message).toMatch(/in 1 s\./);
});

it("caps the wait at 30 s, and allows about two tries a minute after that, against several a second per core on the key file", () => {
  const started = performance.now();
  let tries = 0;
  let waited = 0;
  // An hour of guessing as fast as the endpoint lets one guess
  while (waited < 3_600_000) {
    const err = refusal(() => unlockForDecision(fleet, WRONG, { now, env }));
    tries++;
    const delay = Number(/in (\d+) s\./.exec(err.message)?.[1]) * 1000;
    clock += delay;
    waited += delay;
  }
  const perTryMs = (performance.now() - started) / tries;
  expect(Math.max(...WRONG_PASSPHRASE_DELAYS_MS)).toBe(30_000);
  // 6 tries in the first 61 s, then one every 30 s
  expect(tries).toBeLessThanOrEqual(126);
  console.info(
    `passphrase endpoint: ${tries} tries in an hour of guessing (${(tries / 3600).toFixed(3)}/s); ` +
      `one scrypt try took ${perTryMs.toFixed(0)} ms here, so the key file alone allows ${(1000 / perTryMs).toFixed(1)}/s per core`
  );
  // About 125 scrypt runs: slow on a busy machine
}, 120_000);

it("refuses a key that is not the one the gate trusts", async () => {
  const other = join(root, "other");
  const trusted = createApproverKey(other, ["another", "set", "of", "words"].join(" "));
  const trustFile = join(root, "trust.json");
  await writeFile(trustFile, JSON.stringify(trusted));
  const err = refusal(() =>
    unlockForDecision(fleet, PASS, { now, env: { ...process.env, AWP_GATE_TRUST_FILE: trustFile } })
  );
  expect(err.status).toBe(409);
  expect(err.message).toMatch(/not the key the gate trusts/);
});

it("says so when the fleet has no approver key", () => {
  const err = refusal(() => unlockForDecision(join(root, "nothing"), PASS, { now, env }));
  expect(err.status).toBe(409);
  expect(err.message).toMatch(/no approver key/);
});

it("says how many wrong passphrases were sent since when, so a person sees a guessing program, and forgets them only on a right one", () => {
  const since = new Date(clock).toISOString().slice(0, 19) + "Z";
  expect(wrongPassphrases()).toBeNull();
  refusal(() => unlockForDecision(fleet, WRONG, { now, env }));
  clock += 500;
  const early = refusal(() => unlockForDecision(fleet, PASS, { now, env }));
  expect(early.message).toContain(
    `1 wrong passphrase was sent to this server since ${since}; if that was not you, another program on this machine is guessing.`
  );
  expect(early.message).toMatch(/awp gate approve/);
  for (let i = 0; i < 4; i++) {
    clock += 60_000;
    refusal(() => unlockForDecision(fleet, WRONG, { now, env }));
  }
  // Time alone does not forget them
  clock += 24 * 3_600_000;
  expect(wrongPassphrases()).toEqual({ count: 5, since });
  const fifth = refusal(() => unlockForDecision(fleet, WRONG, { now, env }));
  expect(fifth.message).toContain(`6 wrong passphrases were sent to this server since ${since}`);
  clock += 60_000;
  unlockForDecision(fleet, PASS, { now, env });
  expect(wrongPassphrases()).toBeNull();
});
