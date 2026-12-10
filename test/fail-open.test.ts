import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateText, jsonSchema, streamText, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import type { LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { AuthError, BUDGET_HINT } from '@autessa/core';
import { autessaFirewall, sharedToolDefinitionCache, type VerdictEvent } from '../src/index';
import { followsFailOpen } from '../src/failure';
import { fakeAutessa } from './fakeAutessa';

// failOpen is for an Autessa that can't answer. A setup problem (no key, a rejected key, no permission, no credit,
// a refused request) always fails the call with its hint, so an app never runs unchecked without anyone noticing.

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const textResult = (text: string): LanguageModelV4GenerateResult => ({ content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'end_turn' }, usage, warnings: [] });
const textStream = (chunks: string[]): LanguageModelV4StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't1' },
  ...chunks.map((delta) => ({ type: 'text-delta' as const, id: 't1', delta })),
  { type: 'text-end', id: 't1' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage },
];
const SESSION = 'conv-fail-open';

/** A fetch that answers every firewall check with `status` and `body`. */
function answering(status: number, body: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Runs one `generateText` through the firewall with failOpen; returns what it gave and whether the model ran. */
async function run(client: object, extra: object = {}) {
  const mock = new MockLanguageModelV4({ doGenerate: textResult('model ran') });
  const events: VerdictEvent[] = [];
  const model = wrapLanguageModel({
    model: mock,
    middleware: autessaFirewall({ client, sessionId: SESSION, failOpen: true, onVerdict: (e) => void events.push(e), ...extra }),
  });
  const out = await generateText({ model, prompt: 'Where is order 1042?', maxRetries: 0 }).then(
    (r) => ({ text: r.text, err: undefined as any }),
    (err) => ({ text: undefined, err }),
  );
  return { ...out, modelRan: mock.doGenerateCalls.length > 0, events };
}

beforeEach(() => {
  sharedToolDefinitionCache.clear();
  vi.stubEnv('AUTESSA_API_KEY', '');
  vi.stubEnv('AUTESSA_BASE_URL', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('failOpen never hides a setup problem', () => {
  it('no API key: the call fails with the missing-key error and its hint, and nothing is sent', async () => {
    const api = fakeAutessa();
    const { apiKey: _none, ...noKey } = api.client;
    const { err, modelRan, events } = await run(noKey);
    expect(modelRan).toBe(false);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.code).toBe('missing_api_key');
    expect(err.message).toMatch(/AUTESSA_API_KEY/);
    expect(err.hint).toMatch(/get-api-key/);
    expect(api.calls).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it.each([
    [401, { errors: ['Invalid API key'] }, 'AuthError'],
    [402, { errors: ['Insufficient credit'] }, 'BudgetError'],
    [403, { errors: ['Forbidden'] }, 'PermissionError'],
    [400, { errors: ['Bad request'] }, 'ValidationError'],
    [422, { errors: ['policyName is unknown'] }, 'ValidationError'],
    [404, { errors: ['Not found'] }, 'NotFoundError'],
  ])('a %i from Autessa fails the call (%j)', async (status, body, name) => {
    const api = fakeAutessa();
    const { err, modelRan } = await run({ ...api.client, fetch: answering(status, body) });
    expect(modelRan).toBe(false);
    expect(err?.status).toBe(status);
    expect(err?.name).toBe(name);
  });

  it('the errors keep their hint: a rejected key says to check the key, no credit says to add credit', async () => {
    const api = fakeAutessa();
    const revoked = await run({ ...api.client, fetch: answering(401, { errors: ['Invalid API key'] }) });
    expect(revoked.err.hint).toMatch(/key/i);
    const broke = await run({ ...api.client, fetch: answering(402, { errors: ['Insufficient credit'] }) });
    expect(broke.err.hint).toBe(BUDGET_HINT);
  });

  it('a rejected key on the tool-definitions check fails the call too', async () => {
    const api = fakeAutessa();
    const fetchFn: typeof fetch = async (input, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      return body.phase === 'TOOL_DEFINITIONS' ? answering(403, { errors: ['Forbidden'] })(input, init) : api.fetch(input, init);
    };
    const mock = new MockLanguageModelV4({ doGenerate: textResult('model ran') });
    const model = wrapLanguageModel({ model: mock, middleware: autessaFirewall({ client: { ...api.client, fetch: fetchFn }, sessionId: SESSION, failOpen: true }) });
    const tools = { lookup_order: tool({ description: 'Look up an order', inputSchema: jsonSchema({ type: 'object', properties: {} }), execute: async () => ({}) }) };
    await expect(generateText({ model, prompt: 'Where is order 1042?', tools, maxRetries: 0 })).rejects.toMatchObject({ status: 403 });
    expect(mock.doGenerateCalls).toHaveLength(0);
  });

  it('a rejected key on verify fails the call instead of counting as not verified', async () => {
    const api = fakeAutessa({
      verdicts: { USER_INPUT: { action: 'CHALLENGE', enforced: true, challenge: { challengeId: 'ch-1', prompt: 'Enter the word.' } } },
      routes: { '/clients/aaf/challenge/verify': () => ({ status: 401, body: { errors: ['Invalid API key'] } }) },
    });
    const { err, modelRan } = await run(api.client, { onChallenge: () => 'lantern' });
    expect(modelRan).toBe(false);
    expect(err?.status).toBe(401);
  });

  it('streaming (buffer): a missing key ends the stream with the error and the model never streams', async () => {
    const api = fakeAutessa();
    const { apiKey: _none, ...noKey } = api.client;
    const mock = new MockLanguageModelV4({ doStream: { stream: convertArrayToReadableStream(textStream(['model ', 'ran'])) } });
    const model = wrapLanguageModel({ model: mock, middleware: autessaFirewall({ client: noKey, sessionId: SESSION, failOpen: true }) });
    const errors: unknown[] = [];
    const result = streamText({ model, prompt: 'hi', onError: ({ error }) => void errors.push(error) });
    let text = '';
    for await (const c of result.textStream) text += c;
    expect(text).toBe('');
    expect(mock.doStreamCalls).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as AuthError).code).toBe('missing_api_key');
  });

  it('streaming (audit-only): a rejected key on the end check is reported as a stream error, not skipped', async () => {
    const api = fakeAutessa();
    // The user's message passes; the end-of-reply check is answered 401.
    const fetchFn: typeof fetch = async (input, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      return body.phase === 'FINAL_RESPONSE' ? answering(401, { errors: ['Invalid API key'] })(input, init) : api.fetch(input, init);
    };
    const model = wrapLanguageModel({
      model: new MockLanguageModelV4({ doStream: { stream: convertArrayToReadableStream(textStream(['raw ', 'reply'])) } }),
      middleware: autessaFirewall({ client: { ...api.client, fetch: fetchFn }, sessionId: SESSION, streamMode: 'audit-only', failOpen: true }),
    });
    const errors: unknown[] = [];
    const result = streamText({ model, prompt: 'hi', onError: ({ error }) => void errors.push(error) });
    let text = '';
    for await (const c of result.textStream) text += c;
    expect(text).toBe('raw reply');
    expect(errors).toHaveLength(1);
    expect((errors[0] as AuthError).status).toBe(401);
  });
});

describe('failOpen still covers an Autessa that cannot answer', () => {
  it.each([
    ['a server error (503)', answering(503, { errors: ['unavailable'] })],
    ['a rate limit that outlasts the retries (429)', answering(429, { errors: ['slow down'] })],
    ['no connection', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch],
    ['an answer that is not JSON', (async () => new Response('<html>gateway</html>', { status: 200 })) as typeof fetch],
  ])('%s: the call continues without the check', async (_label, fetchFn) => {
    const api = fakeAutessa();
    const { text, err, modelRan } = await run({ ...api.client, fetch: fetchFn });
    expect(err).toBeUndefined();
    expect(modelRan).toBe(true);
    expect(text).toBe('model ran');
  });

  it('without failOpen the same failures fail the call', async () => {
    const api = fakeAutessa();
    const mock = new MockLanguageModelV4({ doGenerate: textResult('model ran') });
    const model = wrapLanguageModel({ model: mock, middleware: autessaFirewall({ client: { ...api.client, fetch: answering(503, { errors: ['unavailable'] }) }, sessionId: SESSION }) });
    await expect(generateText({ model, prompt: 'hi', maxRetries: 0 })).rejects.toMatchObject({ status: 503 });
    expect(mock.doGenerateCalls).toHaveLength(0);
  });
});

describe('followsFailOpen', () => {
  const like = (status: number, code: string) => Object.assign(new Error('x'), { status, code });

  it('treats an Autessa error from another copy of the client library by its status', () => {
    expect(followsFailOpen(like(401, 'invalid_api_key'))).toBe(false);
    expect(followsFailOpen(like(403, 'forbidden'))).toBe(false);
    expect(followsFailOpen(like(0, 'no_fetch'))).toBe(false);
    expect(followsFailOpen(like(0, 'connection_error'))).toBe(true);
    expect(followsFailOpen(like(502, 'server_error'))).toBe(true);
  });

  it('lets an aborted request (the timeout option) follow failOpen', () => {
    expect(followsFailOpen(new DOMException('The operation timed out.', 'TimeoutError'))).toBe(true);
  });
});
