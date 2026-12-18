import type { Firewall, InspectResponse } from '@autessa/firewall';

/** What `onChallenge` is given when the firewall asks the person to verify. It never holds an answer. */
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
 * Asks the app for the person's answer and verifies it. True only when it passed: the caller then checks the step
 * again. No answer, a wrong one and a verify call that fails are all false. `signal` makes the signal for the verify
 * call, so the time the person takes doesn't count. An error thrown by the hook itself is passed on.
 */
export async function passesChallenge(
  firewall: Firewall,
  hook: OnChallenge,
  event: Omit<ChallengeEvent, 'challengeId' | 'prompt' | 'methods'>,
  signal: () => AbortSignal | undefined,
): Promise<boolean> {
  const challenge = event.verdict.challenge;
  if (!challenge?.challengeId) return false;
  const answer = await hook({
    ...event,
    challengeId: challenge.challengeId,
    ...(challenge.prompt ? { prompt: challenge.prompt } : {}),
    ...(challenge.methods ? { methods: [...challenge.methods] } : {}),
  });
  if (typeof answer !== 'string' || !answer) return false;
  const limit = signal();
  try {
    return (await firewall.handleChallenge(challenge.challengeId, answer, limit ? { signal: limit } : {})).passed;
  } catch (err) {
    // The name and code only: the error could repeat what was sent.
    const { name, code } = err as { name?: string; code?: string };
    console.warn(`Autessa firewall: the answer could not be verified, so the step is stopped (${code ?? name ?? 'error'}).`);
    return false;
  }
}
