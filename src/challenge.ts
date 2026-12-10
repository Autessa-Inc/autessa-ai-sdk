import type { Firewall, InspectResponse } from '@autessa/firewall';
import { followsFailOpen } from './failure';

/**
 * What `onChallenge` is given when the firewall asks the person to verify. It never holds an answer.
 */
export interface ChallengeEvent {
  /** Where the challenge came from: the user's message, or a tool call the model asked for. */
  phase: 'USER_INPUT' | 'TOOL_CALL';
  sessionId: string;
  /** The challenge to answer. */
  challengeId: string;
  /** What to show the person, e.g. "Please enter the word of the day." */
  prompt?: string;
  /** The ways the person can answer (`WORD_OF_DAY`, `PASSPHRASE`, `TOTP`). */
  methods?: string[];
  /** The tool that is waiting (TOOL_CALL). */
  toolName?: string;
  /** The verdict that asked for the challenge. */
  verdict: InspectResponse;
}

/**
 * Shows your own (masked) input and returns what the person typed. Return `null`, `undefined` or `''` when the
 * person cancels. The answer goes straight to Autessa's verify endpoint and never to the model.
 */
export type OnChallenge = (event: ChallengeEvent) => Promise<string | null | undefined> | string | null | undefined;

/**
 * How a challenge ended. `passed`: the request that was waiting runs. `duress`: the person gave their duress word; it
 * looks like a pass to them, but the request that was waiting doesn't run (the caller answers it with "That isn't
 * available right now.", as an Autessa agent does). `failed`: not verified, so the request stops as without a hook.
 */
export type ChallengeOutcome = 'passed' | 'duress' | 'failed';

/**
 * Sends one answer to `POST /clients/aaf/challenge/verify`. The only place this package sends an answer, so it can
 * move to the core SDK's challenge helper in one change. A wrong answer or a lock is `failed`. The duress word is
 * reported as `PASSED` with `duress: true`: that is `duress`, so the request that was waiting does not run.
 */
export async function verifyAnswer(firewall: Firewall, challengeId: string, answer: string, signal?: AbortSignal): Promise<ChallengeOutcome> {
  const r = await firewall.challenge.verify({ challengeId, answer }, signal ? { signal } : {});
  if (r.status !== 'PASSED') return 'failed';
  return r.duress ? 'duress' : 'passed';
}

/**
 * For an enforced CHALLENGE: asks the app's hook for the answer and verifies it. `passed` when the person passed and
 * the request that was waiting may run; `duress` for the duress word (see {@link ChallengeOutcome}). `failed` with no
 * hook, no challenge id, no answer, or a failed answer: the caller then stops the request as it does without a hook.
 *
 * `timeout` limits the verify call only (not the time the person takes to answer). When verify can't run, the
 * error is thrown, or with `failOpen` the person counts as not verified: the waiting request never runs unverified.
 * A setup problem (a missing or rejected key, for example) is always thrown, whatever `failOpen` says.
 * An error thrown by the hook itself is always passed on.
 */
export async function completeChallenge(
  firewall: Firewall,
  hook: OnChallenge | undefined,
  event: Omit<ChallengeEvent, 'challengeId' | 'prompt' | 'methods'>,
  opts: { timeout?: number; failOpen?: boolean } = {},
): Promise<ChallengeOutcome> {
  const challenge = event.verdict.challenge;
  if (!hook || event.verdict.action !== 'CHALLENGE' || !challenge?.challengeId) return 'failed';
  const answer = await hook({
    ...event,
    challengeId: challenge.challengeId,
    ...(challenge.prompt ? { prompt: challenge.prompt } : {}),
    ...(challenge.methods ? { methods: [...challenge.methods] } : {}),
  });
  if (typeof answer !== 'string' || !answer) return 'failed';
  try {
    return await verifyAnswer(firewall, challenge.challengeId, answer, opts.timeout ? AbortSignal.timeout(opts.timeout) : undefined);
  } catch (err) {
    if (opts.failOpen && followsFailOpen(err)) return 'failed';
    throw err;
  }
}
