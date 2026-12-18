import { describe, expect, it } from 'vitest';
import { generateText, stepCountIs } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { autessaAgentTool } from '../src/index';
import { fakeAutessa } from './fakeAutessa';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const opts = { toolCallId: 'x', messages: [], context: {} } as never;

function agentApi(options: { failCreate?: number } = {}) {
  let conversations = 0;
  let failures = options.failCreate ?? 0;
  return fakeAutessa({
    routes: {
      '/clients/agents/execute-create': () => {
        if (failures-- > 0) return { status: 404, body: { errors: ['Agent not found'] } };
        return { conversationId: `conv_${++conversations}` };
      },
      '/clients/agents/execute': (body) => ({
        output: [{ outputType: 'TEXT', content: `Re ${body.conversationId}: ${body.input[0].content}` }],
        agentId: body.agentId,
      }),
    },
  });
}

describe('autessaAgentTool', () => {
  it('keeps one Autessa conversation across tool calls in a generateText run', async () => {
    const api = agentApi();
    const billing = autessaAgentTool({ sessionId: 'session-1', agentId: 'ag_billing', client: api.client, description: 'Answers billing questions' });
    let step = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        step++;
        if (step <= 2) {
          return {
            content: [{ type: 'tool-call', toolCallId: `c${step}`, toolName: 'billing', input: JSON.stringify({ message: `question ${step}` }) }],
            finishReason: { unified: 'tool-calls', raw: 'tool_use' },
            usage,
            warnings: [],
          };
        }
        return { content: [{ type: 'text', text: 'Done.' }], finishReason: { unified: 'stop', raw: 'end_turn' }, usage, warnings: [] };
      },
    });
    const r = await generateText({ model, tools: { billing }, stopWhen: stepCountIs(5), prompt: 'Why was I charged twice?' });
    expect(r.text).toBe('Done.');
    expect(billing.description).toBe('Answers billing questions');

    const creates = api.calls.filter((c) => c.path === '/clients/agents/execute-create');
    const turns = api.calls.filter((c) => c.path === '/clients/agents/execute');
    expect(creates).toHaveLength(1);
    expect(turns.map((c) => c.body.conversationId)).toEqual(['conv_1', 'conv_1']);
    expect(turns.map((c) => c.body.input)).toEqual([[{ inputType: 'TEXT', content: 'question 1' }], [{ inputType: 'TEXT', content: 'question 2' }]]);
    // The session id goes to the agent's tools once, on the first turn.
    expect(typeof turns[0]!.body.environmentVariables.externalId).toBe('string');
    expect(turns[1]!.body.environmentVariables).toBeUndefined();
    const outputs = r.steps.flatMap((s) => s.toolResults.map((t) => t.output));
    expect(outputs).toEqual([
      { reply: 'Re conv_1: question 1', conversationId: 'conv_1' },
      { reply: 'Re conv_1: question 2', conversationId: 'conv_1' },
    ]);
    expect(await billing.conversationId()).toBe('conv_1');
  });

  it('sends the session id, metadata and template variables, and opens one conversation for parallel calls', async () => {
    const api = agentApi();
    const t = autessaAgentTool({
      agentId: 'ag_1',
      client: api.client,
      sessionId: 'session-42',
      metadata: { tier: 'gold', seats: 3 },
      promptTemplateVariables: { shop: 'Example Bikes' },
    });
    await Promise.all([t.execute!({ message: 'a' }, opts), t.execute!({ message: 'b' }, opts)]);
    expect(api.calls.filter((c) => c.path === '/clients/agents/execute-create')).toHaveLength(1);
    const turns = api.calls.filter((c) => c.path === '/clients/agents/execute');
    expect(new Set(turns.map((c) => c.body.conversationId))).toEqual(new Set(['conv_1']));
    // Only the turn that opened the conversation carries the session values.
    const withEnv = turns.filter((c) => c.body.environmentVariables);
    expect(withEnv).toHaveLength(1);
    const first = withEnv[0]!;
    expect(first.body.environmentVariables).toEqual({ externalId: 'session-42', tier: 'gold', seats: '3' });
    expect(first.body.promptTemplateVariables).toEqual({ shop: 'Example Bikes' });
    expect(api.calls.every((c) => c.headers['authorization'] === 'key_test:secret_test')).toBe(true);
  });

  it('returns errors to the model as data and retries opening on the next call', async () => {
    const api = agentApi({ failCreate: 1 });
    const t = autessaAgentTool({ missingSession: 'per_call', agentId: 'ag_missing', client: api.client });
    const failed = (await t.execute!({ message: 'hi' }, opts)) as any;
    expect(failed.error).toMatch(/Agent not found/);
    expect(failed.reply).toBeUndefined();
    expect(await t.conversationId()).toBeUndefined();
    expect(await t.execute!({ message: 'hi again' }, opts)).toEqual({ reply: 'Re conv_1: hi again', conversationId: 'conv_1' });
  });

  it('starts a new conversation after reset()', async () => {
    const api = agentApi();
    const t = autessaAgentTool({ missingSession: 'per_call', agentId: 'ag_1', client: api.client });
    await t.execute!({ message: 'one' }, opts);
    t.reset();
    expect(await t.execute!({ message: 'two' }, opts)).toEqual({ reply: 'Re conv_2: two', conversationId: 'conv_2' });
  });
});
