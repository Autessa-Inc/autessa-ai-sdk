import { AutessaError } from '@autessa/core';

/**
 * Whether a check that failed with `err` may follow `failOpen`. Only when Autessa could not be reached or could not
 * answer usably: no response, a timeout, a 5xx, a rate limit that outlasted the retries, or a response that could not
 * be read.
 *
 * A setup problem is never skipped, whatever `failOpen` says: no API key or one Autessa rejects (401), a key without
 * the permission (403), an account out of credit (402), a request Autessa refused (400, 422, and other 4xx such as
 * the 404 of a wrong base URL), or no `fetch`. Those are raised with their hint, so the app fails where the developer
 * sees it instead of running with no checks.
 */
export function followsFailOpen(err: unknown): boolean {
  const failure = autessaFailure(err);
  // Not an Autessa error: the caller's timeout aborted the request, or the answer could not be read.
  if (!failure) return true;
  const { status, code } = failure;
  if (status === 0) return code !== 'no_fetch'; // never got an answer: unreachable or timed out
  if (status === 408 || status === 429) return true;
  if (status >= 400 && status < 500) return false;
  return true; // 5xx, or a 2xx whose body could not be read
}

function autessaFailure(err: unknown): { status: number; code: string } | undefined {
  if (err instanceof AutessaError) return { status: err.status, code: err.code };
  // The same error from another copy of `@autessa/core` (a `Firewall` built elsewhere, or CommonJS and ESM side by
  // side), where `instanceof` doesn't hold.
  if (err instanceof Error) {
    const { status, code } = err as Error & { status?: unknown; code?: unknown };
    if (typeof status === 'number' && typeof code === 'string') return { status, code };
  }
  return undefined;
}
