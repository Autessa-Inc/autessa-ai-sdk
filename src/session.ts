import { randomUUID } from '@autessa/core';

/** What to do when no conversation id is available: `refuse` (default) throws, `per_call` checks each call on its own. */
export type MissingSession = 'refuse' | 'per_call';

export function resolveMissingSession(value: unknown): MissingSession {
  if (value === undefined) return 'refuse';
  if (value === 'refuse' || value === 'per_call') return value;
  throw new TypeError(`Autessa firewall: missingSession must be 'refuse' or 'per_call', got ${JSON.stringify(value)}.`);
}

let warned = false;

/** For tests: lets the per-call warning show again. */
export function resetMissingSessionWarning(): void {
  warned = false;
}

/**
 * The id to use when the caller gave none. Throws a `TypeError` (not an `AutessaError`, so `failOpen` never turns it
 * into an allow) unless `per_call`, which returns a new random id and warns once per process.
 */
export async function sessionWhenMissing(mode: MissingSession, hint: string): Promise<string> {
  if (mode === 'per_call') {
    if (!warned) {
      warned = true;
      console.warn(
        "Autessa firewall: no conversation id, so each call is checked as a new conversation; tries and approvals won't carry across turns.",
      );
    }
    return randomUUID();
  }
  throw new TypeError(
    `Autessa firewall needs a conversation id so tries and approvals stay with one conversation. ${hint} To check each call on its own instead, set missingSession: 'per_call'.`,
  );
}
