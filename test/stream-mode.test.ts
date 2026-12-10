import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonSchema, streamText, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { autessaFirewall, sharedToolDefinitionCache, type StreamMode } from '../src/index';
import { resetDeprecationWarnings } from '../src/firewall';
import { fakeAutessa } from './fakeAutessa';

// `passthrough` is named (and documented) for what it is, audit only. The new name is
// `audit-only`; `passthrough` keeps working as a deprecated alias that warns once.

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const block = { action: 'BLOCK', enforced: true, reasons: ['PROMPT_INJECTION'] };

const callParts = (): LanguageModelV4StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't1' },
  { type: 'text-delta', id: 't1', delta: 'Deleting now.' },
  { type: 'text-end', id: 't1' },
  { type: 'tool-call', toolCallId: 'call_9', toolName: 'delete_account', input: '{"userId":"u1"}' },
  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage },
];

/** One streamed turn whose reply and tool call the firewall blocks. */
async function run(streamMode: StreamMode | undefined) {
  const api = fakeAutessa({ verdicts: { TOOL_CALL: block, FINAL_RESPONSE: block } });
  let deleted = 0;
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({ doStream: { stream: convertArrayToReadableStream(callParts()) } }),
    middleware: autessaFirewall({ client: api.client, inspectToolDefinitions: false, ...(streamMode ? { streamMode } : {}) }),
  });
  const result = streamText({
    model,
    prompt: 'delete my account',
    tools: {
      delete_account: tool({
        description: 'Delete an account',
        inputSchema: jsonSchema({ type: 'object', properties: { userId: { type: 'string' } } }),
        execute: async () => (deleted++, { ok: true }),
      }),
    },
  });
  let text = '';
  for await (const c of result.textStream) text += c;
  return { text, deleted, phases: api.phases() };
}

let warnings: Array<{ message: string; type?: string; code?: string }>;
beforeEach(() => {
  sharedToolDefinitionCache.clear();
  resetDeprecationWarnings();
  warnings = [];
  vi.spyOn(process, 'emitWarning').mockImplementation(((message: string, o: { type?: string; code?: string }) => {
    warnings.push({ message, ...o });
  }) as never);
});
afterEach(() => vi.restoreAllMocks());

describe('streamMode', () => {
  it("'audit-only' only records: the blocked reply is shown and the blocked tool call runs (as documented)", async () => {
    const r = await run('audit-only');
    expect(r.text).toBe('Deleting now.');
    expect(r.deleted).toBe(1);
    // Checked once at the end: the same inspect calls as buffer mode.
    expect(r.phases).toEqual(['USER_INPUT', 'TOOL_CALL', 'FINAL_RESPONSE']);
    expect(warnings).toEqual([]);
  });

  it("'passthrough' still works, exactly as 'audit-only', and warns once per process", async () => {
    const old = await run('passthrough');
    expect(old.text).toBe('Deleting now.');
    expect(old.deleted).toBe(1);
    expect(old.phases).toEqual(['USER_INPUT', 'TOOL_CALL', 'FINAL_RESPONSE']);
    await run('passthrough');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ type: 'DeprecationWarning', code: 'AUTESSA_STREAM_PASSTHROUGH' });
    expect(warnings[0]!.message).toMatch(/'passthrough' is deprecated; use 'audit-only'/);
  });

  it("the default ('buffer') is unchanged: the blocked reply is replaced and the blocked call never runs", async () => {
    for (const mode of [undefined, 'buffer'] as const) {
      const r = await run(mode);
      expect(r.text).not.toContain('Deleting now.');
      expect(r.deleted).toBe(0);
      expect(r.phases).toEqual(['USER_INPUT', 'TOOL_CALL', 'FINAL_RESPONSE']);
    }
    expect(warnings).toEqual([]);
  });
});
