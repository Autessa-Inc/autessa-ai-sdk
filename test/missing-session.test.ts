import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { autessaAgentTool, autessaFirewall, autessaTools, sharedToolDefinitionCache } from '../src/index';
import { resetMissingSessionWarning } from '../src/session';
import { fakeAutessa } from './fakeAutessa';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const reply = { content: [{ type: 'text' as const, text: 'Hello.' }], finishReason: { unified: 'stop' as const, raw: 'end_turn' }, usage, warnings: [] };
const opts = { toolCallId: 'x', messages: [], context: {} } as never;
const sessions = (api: ReturnType<typeof fakeAutessa>) => api.calls.filter((c) => c.path === '/clients/aaf/inspect').map((c) => c.conversation as string);

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetMissingSessionWarning();
  sharedToolDefinitionCache.clear();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

function setup(options: Parameters<typeof autessaFirewall>[0] = {}) {
  const api = fakeAutessa();
  const mock = new MockLanguageModelV4({ doGenerate: reply });
  const model = wrapLanguageModel({ model: mock, middleware: autessaFirewall({ client: api.client, ...options }) });
  return { api, mock, model };
}

describe('autessaFirewall: missingSession', () => {
  it('refuses by default before any request, and never calls the model', async () => {
    const { api, mock, model } = setup();
    await expect(generateText({ model, prompt: 'Hi' })).rejects.toThrow(/needs a conversation id/);
    expect(api.calls).toHaveLength(0);
    expect(mock.doGenerateCalls).toHaveLength(0);
  });

  it('refuses with failOpen: true too (it is not turned into an allow)', async () => {
    const { api, mock, model } = setup({ failOpen: true });
    await expect(generateText({ model, prompt: 'Hi' })).rejects.toBeInstanceOf(TypeError);
    expect(api.calls).toHaveLength(0);
    expect(mock.doGenerateCalls).toHaveLength(0);
  });

  it('does not count an id found on earlier assistant messages as a conversation id', async () => {
    const { api, model } = setup();
    const history = [
      { role: 'user' as const, content: 'Hi' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Hello.', providerOptions: { autessa: { sessionId: 'conversation-from-browser' } } }] },
      { role: 'user' as const, content: 'More' },
    ];
    await expect(generateText({ model, messages: history })).rejects.toThrow(/needs a conversation id/);
    expect(api.calls).toHaveLength(0);
  });

  it('uses an explicit id, a function, or the per-call provider option as before', async () => {
    const a = setup({ sessionId: 'conversation-1' });
    await generateText({ model: a.model, prompt: 'Hi' });
    expect(new Set(sessions(a.api))).toEqual(new Set(['conversation-1']));

    const b = setup({ sessionId: () => 'conversation-2' });
    await generateText({ model: b.model, prompt: 'Hi' });
    expect(new Set(sessions(b.api))).toEqual(new Set(['conversation-2']));

    const c = setup();
    await generateText({ model: c.model, prompt: 'Hi', providerOptions: { autessa: { sessionId: 'conversation-3' } } });
    expect(new Set(sessions(c.api))).toEqual(new Set(['conversation-3']));
  });

  it('per_call: each call is a new conversation, the checks of one call share an id, and the warning shows once', async () => {
    const { api, model } = setup({ missingSession: 'per_call' });
    await generateText({ model, prompt: 'First' });
    await generateText({ model, prompt: 'Second' });
    const ids = sessions(api);
    expect(ids).toHaveLength(4);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).toBe(ids[3]);
    expect(ids[0]).not.toBe(ids[2]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/no conversation id/);
  });

  it('per_call: an id in the history that this middleware did not make is ignored', async () => {
    const { api, model } = setup({ missingSession: 'per_call' });
    await generateText({
      model,
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'Hello.', providerOptions: { autessa: { sessionId: 'conversation-of-someone-else' } } }] },
        { role: 'user', content: 'More' },
      ],
    });
    expect(sessions(api)).toHaveLength(2);
    expect(sessions(api)).not.toContain('conversation-of-someone-else');
  });

  it('does not put your conversation id on the messages', async () => {
    const { model } = setup({ sessionId: 'conversation-private' });
    const r = await generateText({ model, prompt: 'Hi' });
    expect(JSON.stringify(r.response.messages)).not.toContain('conversation-private');
  });

  it.each(['demo', 'chat-1', 'x'.repeat(1025)])('raises for an id the core refuses (%#), also with failOpen', async (sessionId) => {
    const { api, mock, model } = setup({ sessionId, failOpen: true });
    await expect(generateText({ model, prompt: 'Hi' })).rejects.toMatchObject({ code: expect.stringMatching(/^CONVERSATION_ID_/) });
    expect(api.calls).toHaveLength(0);
    expect(mock.doGenerateCalls).toHaveLength(0);
  });

  it('two conversations at once through one instance never share an id', async () => {
    const { api, model } = setup();
    await Promise.all([
      generateText({ model, prompt: 'A says hi', providerOptions: { autessa: { sessionId: 'conversation-A' } } }),
      generateText({ model, prompt: 'B says hi', providerOptions: { autessa: { sessionId: 'conversation-B' } } }),
    ]);
    const byText = (t: string) => api.calls.filter((c) => c.body.text === t).map((c) => c.conversation);
    expect(byText('A says hi')).toEqual(['conversation-A']);
    expect(byText('B says hi')).toEqual(['conversation-B']);

    const loose = setup({ missingSession: 'per_call' });
    await Promise.all([generateText({ model: loose.model, prompt: 'one' }), generateText({ model: loose.model, prompt: 'two' })]);
    expect(new Set(sessions(loose.api)).size).toBe(2);
  });

  it('rejects an unknown missingSession value at construction', () => {
    expect(() => autessaFirewall({ missingSession: 'shared' as never })).toThrow(/missingSession/);
  });
});

describe('autessaTools: session id', () => {
  const list = [{ name: 'drive_search', description: 'Search Drive', inputSchema: { type: 'object' }, source: 'BUILTIN' }];

  it('needs no id: the definitions are checked under a fresh id, without a warning', async () => {
    const api = fakeAutessa({ tools: list });
    const tools = await autessaTools({ client: api.client });
    expect(Object.keys(tools)).toEqual(['drive_search']);
    sharedToolDefinitionCache.clear();
    await autessaTools({ client: api.client });
    const ids = sessions(api);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('uses an explicit id for the check', async () => {
    const named = fakeAutessa({ tools: list });
    await autessaTools({ client: named.client, sessionId: 'conversation-9' });
    expect(sessions(named)).toEqual(['conversation-9']);
  });

  it('needs no id when definitions are not checked', async () => {
    const api = fakeAutessa({ tools: list });
    const tools = await autessaTools({ client: api.client, inspectDefinitions: false });
    expect(Object.keys(tools)).toEqual(['drive_search']);
  });
});

describe('autessaAgentTool: missingSession', () => {
  const agentApi = () => {
    let n = 0;
    return fakeAutessa({
      routes: {
        '/clients/agents/execute-create': () => ({ conversationId: `conv_${++n}` }),
        '/clients/agents/execute': (body) => ({ output: [{ outputType: 'TEXT', content: `Re ${body.conversationId}` }] }),
      },
    });
  };

  it('refuses by default before the agent is called', async () => {
    const api = agentApi();
    const t = autessaAgentTool({ agentId: 'ag_1', client: api.client });
    await expect(t.execute!({ message: 'hi' }, opts)).rejects.toThrow(/needs a conversation id/);
    expect(api.calls).toHaveLength(0);
  });

  it('per_call sends a new externalId with every message', async () => {
    const api = agentApi();
    const t = autessaAgentTool({ agentId: 'ag_1', client: api.client, missingSession: 'per_call' });
    await t.execute!({ message: 'a' }, opts);
    await t.execute!({ message: 'b' }, opts);
    const ids = api.calls.filter((c) => c.path === '/clients/agents/execute').map((c) => c.body.environmentVariables?.externalId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('rejects an unknown missingSession value', () => {
    expect(() => autessaAgentTool({ agentId: 'ag_1', missingSession: 'x' as never })).toThrow(/missingSession/);
  });
});
