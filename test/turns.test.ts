import { beforeEach, describe, expect, it } from 'vitest';
import { generateText, isStepCount, jsonSchema, streamText, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { LanguageModelV4Content, LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { autessaFirewall, DEFAULT_SAFE_REPLY, Firewall, sharedToolDefinitionCache, type AutessaFirewallOptions } from '../src/index';
import { fakeAutessa } from './fakeAutessa';
import { inTurn, resultsSeen, streams, textStream } from './models';

// What happens to a turn after a step is stopped: what the model is told, what the person sees, and what is sent.

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const answer = (...content: LanguageModelV4Content[]): LanguageModelV4GenerateResult => ({
  content,
  finishReason: content.some((c) => c.type === 'tool-call') ? { unified: 'tool-calls', raw: undefined } : { unified: 'stop', raw: undefined },
  usage,
  warnings: [],
});
const text = (t: string): LanguageModelV4Content => ({ type: 'text', text: t });
const call = (toolName: string, toolCallId = 'call_1'): LanguageModelV4Content => ({ type: 'tool-call', toolCallId, toolName, input: '{"orderId":"1042"}' });
const BLOCK = { action: 'BLOCK', enforced: true };
const ALLOW = { action: 'ALLOW', enforced: true };
const APPROVAL = { action: 'REQUIRE_APPROVAL', enforced: true, eventId: 'evt_1' };
const BLOCKED = "This can't be done.";
const PENDING = "This is waiting for approval. Try the same call again once it's approved.";

let ran: string[] = [];
const make = (name: string) =>
  tool({ description: name, inputSchema: jsonSchema({ type: 'object', properties: { orderId: { type: 'string' } } }), execute: async () => (ran.push(name), `${name} done`) });
const tools = { refund: make('refund'), lookup: make('lookup') };

beforeEach(() => {
  sharedToolDefinitionCache.clear();
  ran = [];
});

const setup = (api: ReturnType<typeof fakeAutessa>, mock: MockLanguageModelV4, options: AutessaFirewallOptions = {}) =>
  wrapLanguageModel({ model: mock, middleware: autessaFirewall({ client: api.client, sessionId: 'conversation-1', ...options }) });

describe('approvals', () => {
  it('tells the model the call is waiting, and the same call runs once approved, with a middleware per request', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: inTurn(APPROVAL, ALLOW) } });
    const first = new MockLanguageModelV4({ doGenerate: [answer(call('refund')), answer(text('It needs an approval.'))] });
    const r = await generateText({ model: setup(api, first), tools, prompt: 'Refund 1042', stopWhen: isStepCount(5) });
    expect(ran).toEqual([]);
    expect(resultsSeen(first.doGenerateCalls[1])).toEqual({ call_1: PENDING });
    expect(r.text).toBe('It needs an approval.');

    const second = new MockLanguageModelV4({ doGenerate: [answer(call('refund', 'call_2')), answer(text('Refunded.'))] });
    await generateText({ model: setup(api, second), tools, prompt: 'Approved, go on', stopWhen: isStepCount(5) });
    expect(ran).toEqual(['refund']);
    const checks = api.calls.filter((c) => c.body.phase === 'TOOL_CALL');
    expect(checks[0]!.body).toEqual(checks[1]!.body);
  });

  it('is not offered when each call is its own conversation', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: APPROVAL } });
    const mock = new MockLanguageModelV4({ doGenerate: [answer(call('refund')), answer(text('No.'))] });
    await generateText({ model: setup(api, mock, { sessionId: undefined, missingSession: 'per_call' } as AutessaFirewallOptions), tools, prompt: 'Refund 1042' });
    expect(resultsSeen(mock.doGenerateCalls[1])).toEqual({ call_1: BLOCKED });
  });
});

describe('stopped tool calls', () => {
  const onlyRefund = { TOOL_CALL: (b: any) => (b.toolName === 'refund' ? BLOCK : ALLOW) };

  it('next to an allowed call: the allowed one runs, and every later step tells the model about the other', async () => {
    const api = fakeAutessa({ verdicts: onlyRefund });
    const mock = new MockLanguageModelV4({ doGenerate: [answer(call('refund', 'a'), call('lookup', 'b')), answer(call('lookup', 'c')), answer(text('Done.'))] });
    const r = await generateText({ model: setup(api, mock), tools, prompt: 'Go', stopWhen: isStepCount(5) });
    expect(ran).toEqual(['lookup', 'lookup']);
    expect(resultsSeen(mock.doGenerateCalls[1])).toEqual({ a: BLOCKED, b: 'lookup done' });
    expect(resultsSeen(mock.doGenerateCalls[2])).toEqual({ a: BLOCKED, b: 'lookup done', c: 'lookup done' });
    expect(r.text).toBe('Done.');
    // The text made here isn't sent back for a check.
    expect(api.calls.filter((c) => c.body.phase === 'TOOL_RESULT')).toHaveLength(2);
  });

  it('stream: the same', async () => {
    const api = fakeAutessa({ verdicts: onlyRefund });
    const parts: LanguageModelV4StreamPart[] = [
      { type: 'stream-start', warnings: [] },
      call('refund', 'a') as LanguageModelV4StreamPart,
      call('lookup', 'b') as LanguageModelV4StreamPart,
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
    ];
    const mock = streams(parts, textStream('Done.'));
    expect(await streamText({ model: setup(api, mock), tools, prompt: 'Go', stopWhen: isStepCount(5) }).text).toBe('Done.');
    expect(ran).toEqual(['lookup']);
    expect(resultsSeen(mock.doStreamCalls[1])).toEqual({ a: BLOCKED, b: 'lookup done' });
  });

  it('a model that keeps asking is stopped after three more tries, with the safe reply', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: BLOCK } });
    const mock = new MockLanguageModelV4({ doGenerate: answer(call('refund')) });
    const r = await generateText({ model: setup(api, mock), tools, prompt: 'Refund 1042' });
    expect(mock.doGenerateCalls).toHaveLength(4);
    expect(r.text).toBe(DEFAULT_SAFE_REPLY);
    expect(r.finishReason).toBe('stop');

    const part = (c: LanguageModelV4Content) => [{ type: 'stream-start', warnings: [] }, c, { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage }] as LanguageModelV4StreamPart[];
    const streamed = streams(part(call('refund')));
    expect(await streamText({ model: setup(api, streamed), tools, prompt: 'Refund 1042' }).text).toBe(DEFAULT_SAFE_REPLY);
    expect(streamed.doStreamCalls).toHaveLength(4);
    expect(ran).toEqual([]);
  });

  it('asks again with the reasoning behind the call, and without forcing a call', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: BLOCK } });
    const reasoning: LanguageModelV4Content = { type: 'reasoning', text: 'I should refund.', providerMetadata: { anthropic: { signature: 'sig' } } };
    const mock = new MockLanguageModelV4({ doGenerate: [answer(reasoning, text('One moment. '), call('refund')), answer(text('I can not.'))] });
    // Called directly: generateText itself throws when a forced call doesn't come back.
    const model = setup(api, mock) as unknown as MockLanguageModelV4;
    const r = await model.doGenerate({ toolChoice: { type: 'required' }, prompt: [{ role: 'user', content: [{ type: 'text', text: 'Refund 1042' }] }] });
    const again = mock.doGenerateCalls[1]!;
    expect(again.toolChoice).toEqual({ type: 'auto' });
    const asked = again.prompt.at(-2)!.content as unknown as Array<Record<string, unknown>>;
    expect(asked.map((p) => p['type'])).toEqual(['reasoning', 'text', 'tool-call']);
    expect(asked[0]!['providerOptions']).toEqual({ anthropic: { signature: 'sig' } });
    expect(r.content).toEqual([text('One moment. '), text('I can not.')]);
  });

  it('stream: keeps the reasoning and its metadata for the second question', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: BLOCK } });
    const parts: LanguageModelV4StreamPart[] = [
      { type: 'stream-start', warnings: [] },
      { type: 'reasoning-start', id: 'r' },
      { type: 'reasoning-delta', id: 'r', delta: 'I should refund.' },
      { type: 'reasoning-end', id: 'r', providerMetadata: { anthropic: { signature: 'sig' } } },
      call('refund') as LanguageModelV4StreamPart,
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
    ];
    const mock = streams(parts, textStream('I can not.'));
    expect(await streamText({ model: setup(api, mock), tools, prompt: 'Refund 1042' }).text).toBe('I can not.');
    expect(mock.doStreamCalls[1]!.prompt.at(-2)!.content[0]).toEqual({ type: 'reasoning', text: 'I should refund.', providerOptions: { anthropic: { signature: 'sig' } } });
  });
});

describe('a stopped reply is never shown, even in part', () => {
  const SECRET = 'SSN 900-12-3456';
  const everywhere: LanguageModelV4StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    { type: 'raw', rawValue: { delta: SECRET } },
    { type: 'reasoning-start', id: 'r' },
    { type: 'reasoning-delta', id: 'r', delta: SECRET },
    { type: 'reasoning-end', id: 'r' },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'Your ' },
    { type: 'text-delta', id: 't', delta: SECRET },
    { type: 'text-end', id: 't', providerMetadata: { test: { citedText: SECRET } } },
    { type: 'source', sourceType: 'url', id: 's', url: 'https://example.test', title: SECRET },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
  ];

  it.each([
    ['stopped', { ...BLOCK, safeReply: 'Not that.' }, 'Not that.', 'content-filter'],
    ['waiting for a check the app cannot offer', { action: 'CHALLENGE', enforced: true }, DEFAULT_SAFE_REPLY, 'content-filter'],
    ['masked', { action: 'FLAG', enforced: true, redactedText: 'Your SSN [SSN]' }, 'Your SSN [SSN]', 'stop'],
  ])('stream, %s: no part carries it', async (_label, verdict, shown, finish) => {
    const api = fakeAutessa({ verdicts: { FINAL_RESPONSE: verdict } });
    const r = streamText({ model: setup(api, streams(everywhere)), prompt: 'SSN?', includeRawChunks: true } as Parameters<typeof streamText>[0]);
    const seen: unknown[] = [];
    for await (const p of r.fullStream) seen.push(p);
    expect(JSON.stringify(seen)).not.toContain('900-12');
    expect(await r.text).toBe(shown);
    expect(await r.finishReason).toBe(finish);
  });

  it("generate: the provider's own copy of the reply is left out too", async () => {
    const api = fakeAutessa({ verdicts: { FINAL_RESPONSE: BLOCK } });
    const mock = new MockLanguageModelV4({ doGenerate: { ...answer(text(SECRET)), response: { id: 'resp_1', body: { text: SECRET } } } });
    const model = setup(api, mock) as unknown as MockLanguageModelV4;
    const r = await model.doGenerate({ prompt: [{ role: 'user', content: [text('SSN?') as { type: 'text'; text: string }] }] });
    expect(JSON.stringify(r)).not.toContain('900-12');
    expect(r.response?.id).toBe('resp_1');
  });

  it('stream: a check that can not be made shows nothing', async () => {
    const api = fakeAutessa({ verdicts: { FINAL_RESPONSE: { ok: true } } });
    const errors: unknown[] = [];
    const r = streamText({ model: setup(api, streams(everywhere), { failOpen: true }), prompt: 'SSN?', onError: (e) => void errors.push(e.error) });
    let out = '';
    for await (const c of r.textStream) out += c;
    expect(out).toBe('');
    expect(errors[0]).toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('what is sent', () => {
  it('the person on every check, and the tool settings on the call and the result', async () => {
    const api = fakeAutessa();
    const mock = new MockLanguageModelV4({ doGenerate: [answer(call('refund')), answer(text('Done.'))] });
    const model = setup(api, mock, { subjectId: 'user-1', toolServer: 'shop', gatedTools: ['refund'], sensitiveTools: ['refund'], toolTypes: { refund: 'API_CALL' } });
    await generateText({ model, tools, prompt: 'Refund 1042', stopWhen: isStepCount(5) });
    expect(api.phases()).toEqual(['TOOL_DEFINITIONS', 'USER_INPUT', 'TOOL_CALL', 'TOOL_RESULT', 'FINAL_RESPONSE']);
    expect(api.calls.every((c) => c.body.subjectId === 'user-1' && c.conversation === 'conversation-1')).toBe(true);
    expect(api.started).toEqual([{ conversationId: 'conversation-1', subjectId: 'user-1' }]);
    const settings = { toolName: 'refund', toolServer: 'shop', toolGated: true, toolDisclosure: { sensitive: true }, toolType: 'API_CALL' };
    expect(api.calls[2]!.body).toMatchObject(settings);
    expect(api.calls[3]!.body).toMatchObject(settings);
  });

  it('no settings for a tool without any, and no server name when the definitions are not checked', async () => {
    const api = fakeAutessa();
    const mock = new MockLanguageModelV4({ doGenerate: [answer(call('lookup')), answer(text('Done.'))] });
    await generateText({ model: setup(api, mock, { gatedTools: ['refund'], inspectToolDefinitions: false }), tools, prompt: 'Look', stopWhen: isStepCount(5) });
    for (const c of api.calls) for (const k of ['toolGated', 'toolDisclosure', 'toolType', 'toolServer']) expect(c.body).not.toHaveProperty(k);
  });

  it('one session start for many middlewares that share a Firewall, and a signed id as it is', async () => {
    const api = fakeAutessa();
    const firewall = new Firewall(api.client);
    const ask = (options: AutessaFirewallOptions) => generateText({ model: setup(api, new MockLanguageModelV4({ doGenerate: answer(text('Hi.')) }), options), prompt: 'Hi' });
    await ask({ firewall });
    await ask({ firewall });
    expect(api.started).toHaveLength(1);
    await ask({ firewall, sessionId: 'aafs1.test.signed.1.sig' });
    expect(api.started).toHaveLength(1);
    expect(api.calls.at(-1)!.body.sessionId).toBe('aafs1.test.signed.1.sig');
  });
});

describe('texts', () => {
  it("the app's safe reply is only for a server that sends none", async () => {
    const show = async (verdict: object) =>
      (await generateText({ model: setup(fakeAutessa({ verdicts: { USER_INPUT: verdict } }), new MockLanguageModelV4(), { safeReply: 'Ask me something else.' }), prompt: 'x' })).text;
    expect(await show(BLOCK)).toBe('Ask me something else.');
    expect(await show({ ...BLOCK, safeReply: "The policy's." })).toBe("The policy's.");
    expect(await show({ ...BLOCK, instructions: [{ type: 'replace', text: 'From the instructions.' }, { type: 'stop_turn' }] })).toBe('From the instructions.');
  });

  it("the history keeps the server's text in place of a stopped message", async () => {
    const instructions = [{ type: 'tombstone', text: '[gone]' }, { type: 'replace', text: 'No.' }, { type: 'stop_turn' }];
    const api = fakeAutessa({ verdicts: { USER_INPUT: inTurn({ ...BLOCK, instructions }, ALLOW) } });
    const mock = new MockLanguageModelV4({ doGenerate: answer(text('Hi.')) });
    const model = setup(api, mock);
    const r = await generateText({ model, prompt: 'bad' });
    await generateText({ model, messages: [{ role: 'user', content: 'bad' }, ...r.response.messages, { role: 'user', content: 'good' }] });
    expect(mock.doGenerateCalls[0]!.prompt[0]!.content).toEqual([{ type: 'text', text: '[gone]' }]);
  });
});

describe('limits', () => {
  it('timeout also covers starting the session', async () => {
    const api = fakeAutessa();
    const stuck: typeof fetch = (input, init) => (String(input).endsWith('/session/start') ? new Promise(() => {}) : api.fetch(input, init));
    const go = (failOpen: boolean) =>
      generateText({ model: setup(api, new MockLanguageModelV4({ doGenerate: answer(text('Hi.')) }), { client: { ...api.client, fetch: stuck }, timeout: 40, failOpen }), prompt: 'Hi', maxRetries: 0 });
    await expect(go(false)).rejects.toThrow();
    expect((await go(true)).text).toBe('Hi.');
  });

  it('per_call: a withheld result stays withheld on later steps of the same call', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_RESULT: inTurn(BLOCK, ALLOW) } });
    const mock = new MockLanguageModelV4({ doGenerate: [answer(call('refund', 'a')), answer(call('lookup', 'b')), answer(text('Done.'))] });
    await generateText({ model: setup(api, mock, { sessionId: undefined, missingSession: 'per_call' } as AutessaFirewallOptions), tools, prompt: 'Go', stopWhen: isStepCount(5) });
    expect(resultsSeen(mock.doGenerateCalls[2])).toEqual({ a: 'Result removed by policy.', b: 'lookup done' });
  });

  it('a hand-made call that skips transformParams is checked the same', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_RESULT: BLOCK } });
    const mock = new MockLanguageModelV4({ doGenerate: answer(text('Hi.')) });
    const mw = autessaFirewall({ client: api.client, sessionId: 'conversation-1' });
    const params = { prompt: [{ role: 'tool' as const, content: [{ type: 'tool-result' as const, toolCallId: 'a', toolName: 'lookup', output: { type: 'text' as const, value: 'raw' } }] }] };
    await mw.wrapGenerate!({ params, model: mock, doGenerate: async () => mock.doGenerate(params), doStream: async () => mock.doStream(params) });
    expect(resultsSeen(mock.doGenerateCalls[0])).toEqual({ a: 'Result removed by policy.' });
  });
});
