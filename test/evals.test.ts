import { describe, expect, it } from 'vitest';
import { generateText, jsonSchema, stepCountIs, tool, type ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { gradeGeneration, toEvalTurns } from '../src/index';
import { fakeAutessa } from './fakeAutessa';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

function gradeApi() {
  return fakeAutessa({
    routes: {
      '/clients/evaluations/grade': () => ({ passed: true, expectedOutcomeVerdict: { rating: 'MET', justification: 'Status given.' } }),
    },
  });
}

describe('gradeGeneration', () => {
  it('grades a generateText run with its tool calls and results', async () => {
    let step = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () =>
        ++step === 1
          ? {
              content: [
                { type: 'text', text: 'Let me check.' },
                { type: 'tool-call', toolCallId: 'c1', toolName: 'lookup_order', input: '{"orderId":"1042","verbose":true}' },
              ],
              finishReason: { unified: 'tool-calls', raw: 'tool_use' },
              usage,
              warnings: [],
            }
          : { content: [{ type: 'text', text: 'Order 1042 shipped yesterday.' }], finishReason: { unified: 'stop', raw: 'end_turn' }, usage, warnings: [] },
    });
    const lookup_order = tool({
      inputSchema: jsonSchema<{ orderId: string; verbose?: boolean }>({ type: 'object', properties: { orderId: { type: 'string' }, verbose: { type: 'boolean' } } }),
      execute: async () => ({ status: 'shipped' }),
    });
    const system = 'Help customers check order status.';
    const prompt = 'Where is order 1042?';
    const result = await generateText({ model, system, prompt, tools: { lookup_order }, stopWhen: stepCountIs(3) });

    const api = gradeApi();
    const res = await gradeGeneration({ result, system, prompt, expectedOutcome: 'Gives the order status.', client: api.client });
    expect(res.passed).toBe(true);
    expect(res.expectedOutcomeVerdict?.rating).toBe('MET');
    const call = api.calls.find((c) => c.path === '/clients/evaluations/grade')!;
    expect(call.body).toEqual({
      agentInstructions: system,
      expectedOutcome: 'Gives the order status.',
      turns: [
        { role: 'USER', content: 'Where is order 1042?' },
        { role: 'ASSISTANT', content: 'Let me check.' },
        { role: 'TOOL_CALL', toolName: 'lookup_order', arguments: { orderId: '1042', verbose: 'true' } },
        { role: 'TOOL_RESULT', toolName: 'lookup_order', result: '{"status":"shipped"}' },
        { role: 'ASSISTANT', content: 'Order 1042 shipped yesterday.' },
      ],
    });
  });

  it('takes instructions from system messages and falls back to the result text', async () => {
    const api = gradeApi();
    const messages: ModelMessage[] = [
      { role: 'system', content: 'You help with orders.' },
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    ];
    await gradeGeneration({ result: { text: 'Hello! How can I help?' }, messages, evaluationNotes: 'Be strict.', client: api.client });
    expect(api.calls[0]!.body).toEqual({
      agentInstructions: 'You help with orders.',
      evaluationNotes: 'Be strict.',
      turns: [
        { role: 'USER', content: 'Hi' },
        { role: 'ASSISTANT', content: 'Hello! How can I help?' },
      ],
    });
  });

  it('asks for instructions when there are none', async () => {
    await expect(gradeGeneration({ result: { text: 'ok' }, prompt: 'hi', client: gradeApi().client })).rejects.toThrow(/agentInstructions/);
  });
});

describe('toEvalTurns', () => {
  it('maps tool results of every kind', () => {
    const turns = toEvalTurns([
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'a', toolName: 't', output: { type: 'text', value: 'plain' } },
          { type: 'tool-result', toolCallId: 'b', toolName: 't', output: { type: 'error-text', value: 'boom' } },
          { type: 'tool-result', toolCallId: 'c', toolName: 't', output: { type: 'execution-denied', reason: 'user said no' } },
          { type: 'tool-result', toolCallId: 'd', toolName: 't', output: { type: 'content', value: [{ type: 'text', text: 'parts' }] } },
        ],
      },
    ]);
    expect(turns.map((t) => t.result)).toEqual(['plain', 'boom', 'Not run: user said no', 'parts']);
  });
});
