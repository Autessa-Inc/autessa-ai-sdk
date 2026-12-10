import { beforeEach, describe, expect, it } from 'vitest';
import { generateText, isStepCount, jsonSchema, streamText, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import type { LanguageModelV4CallOptions, LanguageModelV4Content, LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { autessaFirewall, NOT_AVAILABLE, sharedToolDefinitionCache } from '../src/index';
import { fakeAutessa } from './fakeAutessa';

// An enforced DURESS at a tool call means the tool doesn't run, and the model is told only
// "That isn't available right now." (the same answer an Autessa agent gives).

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const duress = { action: 'DURESS', enforced: true, findings: [] };
const APOLOGY = 'Sorry, I can’t do that right now.';

const refundCall = (id = 'call_1'): LanguageModelV4Content => ({ type: 'tool-call', toolCallId: id, toolName: 'issue_refund', input: '{"orderId":"1042"}' });
const lookupCall = (id = 'call_2'): LanguageModelV4Content => ({ type: 'tool-call', toolCallId: id, toolName: 'lookup_order', input: '{"orderId":"1042"}' });

/** A model that answers each call with the next scripted content (the last one repeats). */
function scripted(steps: LanguageModelV4Content[][]) {
  let n = 0;
  const next = () => steps[Math.min(n++, steps.length - 1)]!;
  const finish = (c: LanguageModelV4Content[]) =>
    c.some((p) => p.type === 'tool-call') ? { unified: 'tool-calls' as const, raw: 'tool_use' } : { unified: 'stop' as const, raw: 'end_turn' };
  return new MockLanguageModelV4({
    doGenerate: async (): Promise<LanguageModelV4GenerateResult> => {
      const c = next();
      return { content: c, finishReason: finish(c), usage, warnings: [] };
    },
    doStream: async () => {
      const c = next();
      const parts: LanguageModelV4StreamPart[] = [{ type: 'stream-start', warnings: [] }];
      c.forEach((p, i) => {
        if (p.type === 'text') parts.push({ type: 'text-start', id: `t${i}` }, { type: 'text-delta', id: `t${i}`, delta: p.text }, { type: 'text-end', id: `t${i}` });
        else parts.push(p as LanguageModelV4StreamPart);
      });
      parts.push({ type: 'finish', finishReason: finish(c), usage });
      return { stream: convertArrayToReadableStream(parts) };
    },
  });
}

function tools() {
  const ran: string[] = [];
  const set = {
    issue_refund: tool({
      description: 'Refund an order',
      inputSchema: jsonSchema<{ orderId: string }>({ type: 'object', properties: { orderId: { type: 'string' } } }),
      execute: async () => {
        ran.push('issue_refund');
        return { refunded: true };
      },
    }),
    lookup_order: tool({
      description: 'Look up an order',
      inputSchema: jsonSchema<{ orderId: string }>({ type: 'object', properties: { orderId: { type: 'string' } } }),
      execute: async () => {
        ran.push('lookup_order');
        return { status: 'shipped' };
      },
    }),
  };
  return { ran, set };
}

/** The tool results the model was sent on one call, by tool call id. */
function resultsSeen(call: LanguageModelV4CallOptions | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const m of call?.prompt ?? []) {
    if (m.role !== 'tool') continue;
    for (const p of m.content) if (p.type === 'tool-result') out[p.toolCallId] = (p.output as { value?: unknown }).value;
  }
  return out;
}

const firewallFor = (api: ReturnType<typeof fakeAutessa>, extra: Record<string, unknown> = {}) =>
  autessaFirewall({ client: api.client, inspectToolDefinitions: false, ...extra });

beforeEach(() => sharedToolDefinitionCache.clear());

describe('DURESS at a tool call', () => {
  for (const mode of ['generate', 'stream'] as const) {
    it(`${mode}: the tool doesn't run and the model is told only that it isn't available`, async () => {
      const api = fakeAutessa({ verdicts: { TOOL_CALL: duress } });
      const mock = scripted([[refundCall()], [{ type: 'text', text: APOLOGY }]]);
      const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
      const { ran, set } = tools();
      let text: string;
      let messages: unknown;
      if (mode === 'generate') {
        const r = await generateText({ model, tools: set, prompt: 'Refund order 1042' });
        text = r.text;
        messages = r.response.messages;
        expect(r.finishReason).toBe('stop');
        expect(r.usage.inputTokens).toBe(20); // both model calls are counted
      } else {
        const r = streamText({ model, tools: set, prompt: 'Refund order 1042' });
        text = await r.text;
        messages = (await r.response).messages;
      }
      expect(ran).toEqual([]);
      const calls = mode === 'generate' ? mock.doGenerateCalls : mock.doStreamCalls;
      expect(calls).toHaveLength(2);
      expect(resultsSeen(calls[1])).toEqual({ call_1: NOT_AVAILABLE });
      expect(NOT_AVAILABLE).toBe("That isn't available right now.");
      expect(text).toBe(APOLOGY);
      // Nothing the app or the person gets mentions duress or the firewall, and the stopped call isn't in the reply.
      expect(JSON.stringify(messages)).not.toMatch(/duress|firewall|wasn't allowed|issue_refund/i);
      expect(api.phases()).toEqual(['USER_INPUT', 'TOOL_CALL', 'FINAL_RESPONSE']);
    });
  }

  it('runs the other calls of the same step, and the next step tells the model the duress call is not available', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: (b: { toolName: string }) => (b.toolName === 'issue_refund' ? duress : { action: 'ALLOW', enforced: true }) } });
    const mock = scripted([[lookupCall('c_lookup'), refundCall('c_refund')], [{ type: 'text', text: 'It shipped; I can’t refund it right now.' }]]);
    const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
    const { ran, set } = tools();
    const r = await generateText({ model, tools: set, prompt: 'Where is 1042? Refund it.', stopWhen: isStepCount(3) });
    expect(ran).toEqual(['lookup_order']);
    expect(mock.doGenerateCalls).toHaveLength(2);
    expect(resultsSeen(mock.doGenerateCalls[1])).toEqual({ c_lookup: { status: 'shipped' }, c_refund: NOT_AVAILABLE });
    const assistant = mock.doGenerateCalls[1]!.prompt.find((m) => m.role === 'assistant')!;
    expect(assistant.content.filter((p) => p.type === 'tool-call').map((p) => (p as { toolCallId: string }).toolCallId)).toEqual(['c_lookup', 'c_refund']);
    // The result we made up isn't sent to the firewall as a tool result; the real one is.
    expect(api.calls.filter((c) => c.body.phase === 'TOOL_RESULT').map((c) => c.body.toolName)).toEqual(['lookup_order']);
    expect(r.text).toBe('It shipped; I can’t refund it right now.');
  });

  it('stops asking again after a few rounds when the model keeps calling the tool', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: duress } });
    const mock = scripted([[refundCall()]]);
    const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
    const { ran, set } = tools();
    const r = await generateText({ model, tools: set, prompt: 'Refund order 1042' });
    expect(ran).toEqual([]);
    expect(mock.doGenerateCalls).toHaveLength(4); // the first answer and three more
    expect(r.toolCalls).toEqual([]);
  });

  it('in monitor mode the tool runs as before', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: { ...duress, enforced: false } } });
    const mock = scripted([[refundCall()]]);
    const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
    const { ran, set } = tools();
    await generateText({ model, tools: set, prompt: 'Refund order 1042' });
    expect(ran).toEqual(['issue_refund']);
    expect(mock.doGenerateCalls).toHaveLength(1);
  });

  it('stream: a re-asked answer keeps a tool call and its streamed input under the same id', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: (b: { toolName: string }) => (b.toolName === 'issue_refund' ? duress : { action: 'ALLOW', enforced: true }) } });
    const answers: LanguageModelV4StreamPart[][] = [
      [refundCall('call_1') as LanguageModelV4StreamPart],
      [
        { type: 'tool-input-start', id: 'call_2', toolName: 'lookup_order' },
        { type: 'tool-input-delta', id: 'call_2', delta: '{"orderId":"1042"}' },
        { type: 'tool-input-end', id: 'call_2' },
        lookupCall('call_2') as LanguageModelV4StreamPart,
        refundCall('call_3') as LanguageModelV4StreamPart,
      ],
      [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'It shipped.' }, { type: 'text-end', id: 't' }],
    ];
    let n = 0;
    const mock = new MockLanguageModelV4({
      doStream: async () => {
        const c = answers[Math.min(n++, answers.length - 1)]!;
        const calls = c.some((p) => p.type === 'tool-call');
        return {
          stream: convertArrayToReadableStream<LanguageModelV4StreamPart>([
            { type: 'stream-start', warnings: [] },
            ...c,
            { type: 'finish', finishReason: calls ? { unified: 'tool-calls', raw: 'tool_use' } : { unified: 'stop', raw: 'end_turn' }, usage },
          ]),
        };
      },
    });
    const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
    const { ran, set } = tools();
    const r = streamText({ model, tools: set, prompt: 'Where is 1042? Refund it.', stopWhen: isStepCount(3) });
    const inputIds: string[] = [];
    const callIds: string[] = [];
    for await (const p of r.fullStream) {
      if (p.type === 'tool-input-start') inputIds.push(p.id);
      if (p.type === 'tool-call') callIds.push(p.toolCallId);
    }
    expect(inputIds).toHaveLength(1);
    expect(callIds).toEqual(inputIds);
    expect(ran).toEqual(['lookup_order']);
    // The next step still tells the model the refund (stopped alongside the renamed lookup) isn't available.
    expect(mock.doStreamCalls).toHaveLength(3);
    expect(resultsSeen(mock.doStreamCalls[2])).toEqual({ [inputIds[0]!]: { status: 'shipped' }, call_3: NOT_AVAILABLE });
    expect(await r.text).toBe('It shipped.');
  });

  it("a stopped call from one conversation is never added to another that reuses the same tool call id", async () => {
    const api = fakeAutessa({ verdicts: { TOOL_CALL: (b: { toolName: string }) => (b.toolName === 'issue_refund' ? duress : { action: 'ALLOW', enforced: true }) } });
    const middleware = firewallFor(api);
    // Conversation A: the lookup runs, the refund is stopped, and the app ends the loop after that step.
    const a = scripted([[lookupCall('call_0'), refundCall('call_1')]]);
    await generateText({ model: wrapLanguageModel({ model: a, middleware }), tools: tools().set, prompt: 'Refund 1042', stopWhen: isStepCount(1), providerOptions: { autessa: { sessionId: 'conv-A' } } });
    // Conversation B: a provider that reuses ids also says call_0.
    const b = scripted([[lookupCall('call_0')], [{ type: 'text', text: 'It shipped.' }]]);
    await generateText({ model: wrapLanguageModel({ model: b, middleware }), tools: tools().set, prompt: 'Where is 1042?', stopWhen: isStepCount(2), providerOptions: { autessa: { sessionId: 'conv-B' } } });
    expect(b.doGenerateCalls).toHaveLength(2);
    expect(resultsSeen(b.doGenerateCalls[1])).toEqual({ call_0: { status: 'shipped' } });
    expect(JSON.stringify(b.doGenerateCalls[1]!.prompt)).not.toContain('issue_refund');
  });

  it('DURESS on the user message still carries on', async () => {
    const api = fakeAutessa({ verdicts: { USER_INPUT: duress } });
    const mock = scripted([[{ type: 'text', text: 'One moment.' }]]);
    const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
    expect((await generateText({ model, prompt: 'harbor' })).text).toBe('One moment.');
  });
});

describe('DURESS at a tool result', () => {
  for (const mode of ['generate', 'stream'] as const) {
    it(`${mode}: the result is withheld and the model is told only that it isn't available`, async () => {
      const api = fakeAutessa({ verdicts: { TOOL_RESULT: duress } });
      const mock = scripted([[lookupCall()], [{ type: 'text', text: APOLOGY }]]);
      const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
      const { ran, set } = tools();
      const text =
        mode === 'generate'
          ? (await generateText({ model, tools: set, prompt: 'Where is 1042?', stopWhen: isStepCount(2) })).text
          : await streamText({ model, tools: set, prompt: 'Where is 1042?', stopWhen: isStepCount(2) }).text;
      expect(ran).toEqual(['lookup_order']);
      const calls = mode === 'generate' ? mock.doGenerateCalls : mock.doStreamCalls;
      expect(calls).toHaveLength(2);
      expect(resultsSeen(calls[1])).toEqual({ call_2: NOT_AVAILABLE });
      expect(JSON.stringify(calls[1]!.prompt)).not.toMatch(/shipped|firewall|duress/i);
      expect(text).toBe(APOLOGY);
    });
  }

  it('in monitor mode the model gets the result as before', async () => {
    const api = fakeAutessa({ verdicts: { TOOL_RESULT: { ...duress, enforced: false } } });
    const mock = scripted([[lookupCall()], [{ type: 'text', text: 'It shipped.' }]]);
    const model = wrapLanguageModel({ model: mock, middleware: firewallFor(api) });
    await generateText({ model, tools: tools().set, prompt: 'Where is 1042?', stopWhen: isStepCount(2) });
    expect(resultsSeen(mock.doGenerateCalls[1])).toEqual({ call_2: { status: 'shipped' } });
  });
});
