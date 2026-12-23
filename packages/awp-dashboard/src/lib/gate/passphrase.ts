/**
 * The approver's passphrase on the dashboard's server. Server only.
 *
 * The person types it for each decision; it arrives in the body of one POST
 * and is used to unlock the approver key for that decision. It is not kept:
 * not in memory past the request, not in a cookie, the URL, a log, an event,
 * an error message or a file.
 *
 * Any process of the user can post to the local server, so a wrong passphrase
 * makes the next try wait: 1, 2, 4, 8, 16, then 30 s, and a try that comes
 * earlier is answered with 429 without being tried. The endpoint then allows
 * about two guesses a minute, where the key file itself, which every session
 * can read, allows one guess per scrypt run (a few a second per core). It is
 * not a better oracle than that file; the passphrase is what protects both.
 *
 * The other side of that: a program that keeps sending wrong passphrases keeps
 * the person out too, for as long as it goes on, because the next free try
 * goes to whoever asks first, and nothing tells the page's request from
 * another program's. So every refusal, and the queue's list, says how many
 * wrong passphrases arrived since when; `awp gate approve` in a terminal is
 * not affected. The count is forgotten on a right passphrase and when the
 * server restarts, not with time.
 */

import {
  ApproverKeyError,
  loadTrustAnchor,
  unlockApproverKey,
  type UnlockedKey,
} from "@agent-workspace/utils/gate-approval";

/** Wait after the 1st, 2nd, ... wrong passphrase in a row; the last one repeats */
export const WRONG_PASSPHRASE_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

/** Why a decision did not get as far as the key: 401 missing, 403 wrong, 409 no usable key, 429 too early */
export class PassphraseError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403 | 409 | 429,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "PassphraseError";
  }
}

interface Throttle {
  failures: number;
  notBefore: number;
  /** When the first of `failures` arrived (ms) */
  since: number;
}

// One count for the whole server process: each route is bundled on its own, so module state would be one per route
const THROTTLE = Symbol.for("awp.dashboard.passphraseThrottle");
function throttle(): Throttle {
  const g = globalThis as { [THROTTLE]?: Throttle };
  return (g[THROTTLE] ??= { failures: 0, notBefore: 0, since: 0 });
}

/** For tests: forget wrong tries */
export function resetPassphraseThrottle(): void {
  Object.assign(throttle(), { failures: 0, notBefore: 0, since: 0 });
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";

/** The wrong passphrases since the last right one, and since when; null when there are none */
export function wrongPassphrases(): { count: number; since: string } | null {
  const state = throttle();
  return state.failures > 0 ? { count: state.failures, since: stamp(state.since) } : null;
}

/** What a person needs to know when wrong passphrases make them wait */
function whoGuesses(state: Throttle): string {
  const n = state.failures;
  return (
    `${n} wrong passphrase${n === 1 ? " was" : "s were"} sent to this server since ${stamp(state.since)}; ` +
    "if that was not you, another program on this machine is guessing. " +
    "It can keep this page waiting for as long as it goes on; `awp gate approve` in a terminal is not affected."
  );
}

/**
 * Unlock the approver key of `fleet` with the passphrase a person typed, or
 * throw `PassphraseError`. The key is the one the gate trusts, or this throws.
 */
export function unlockForDecision(
  fleet: string,
  passphrase: unknown,
  options: { now?: () => number; env?: NodeJS.ProcessEnv } = {}
): UnlockedKey {
  const now = options.now ?? Date.now;
  if (typeof passphrase !== "string" || passphrase === "")
    throw new PassphraseError("This needs the approver's passphrase. Nothing was changed.", 401);
  const state = throttle();
  const wait = state.notBefore - now();
  if (wait > 0)
    throw new PassphraseError(
      `Too soon after a wrong passphrase: the next try is taken in ${seconds(wait)} s. Nothing was changed. ${whoGuesses(state)}`,
      429,
      seconds(wait)
    );
  let key: UnlockedKey;
  try {
    key = unlockApproverKey(fleet, passphrase);
  } catch (err) {
    if (err instanceof ApproverKeyError && err.message === "Wrong passphrase.") {
      if (state.failures === 0) state.since = now();
      state.failures++;
      const delay =
        WRONG_PASSPHRASE_DELAYS_MS[Math.min(state.failures, WRONG_PASSPHRASE_DELAYS_MS.length) - 1];
      state.notBefore = now() + delay;
      throw new PassphraseError(
        `Wrong passphrase. Nothing was changed. The next try is taken in ${seconds(delay)} s. ${whoGuesses(state)}`,
        403
      );
    }
    // No key file, or one that cannot be read: the message names the file, never the passphrase
    throw new PassphraseError(
      `${err instanceof Error ? err.message : "The approver key cannot be used."} Nothing was changed.`,
      409
    );
  }
  state.failures = 0;
  state.notBefore = 0;
  const anchor = loadTrustAnchor(fleet, options.env);
  if (anchor && anchor.key.keyId !== key.keyId)
    throw new PassphraseError(
      `The approver key ${key.keyId} is not the key the gate trusts (${anchor.key.keyId}, ${anchor.file}). Nothing was changed.`,
      409
    );
  return key;
}
