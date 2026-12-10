import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { generateText, isStepCount, jsonSchema, tool, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { LanguageModelV4Content, LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import { autessaFirewall, sharedToolDefinitionCache } from '../src/index';
import { fakeAutessa } from './fakeAutessa';

// The README opens with which points the middleware checks, and claims none it doesn't. The examples
// send a subjectId and never use a fixed session id.

const root = resolve(__dirname, '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const POINTS = ['USER_INPUT', 'TOOL_DEFINITIONS', 'TOOL_CALL', 'TOOL_RESULT', 'FINAL_RESPONSE', 'VOICE'];

/** The body rows of the first table under `heading`: first column -> second column. */
function table(md: string, heading: string): Map<string, string> {
  const start = md.indexOf(heading);
  expect(start, `missing "${heading}"`).toBeGreaterThanOrEqual(0);
  const lines: string[] = [];
  for (const line of md.slice(start + heading.length).split(/\r?\n/)) {
    if (line.startsWith('|')) lines.push(line);
    else if (lines.length) break;
  }
  const rows = new Map<string, string>();
  for (const line of lines.slice(2)) {
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    rows.set(cells[0]!, cells[1]!);
  }
  return rows;
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

/** The phases the middleware sends in a run that reaches every point: a tool call, its result, then a reply. */
async function phasesChecked(): Promise<Set<string>> {
  const api = fakeAutessa();
  const steps: LanguageModelV4Content[][] = [
    [{ type: 'tool-call', toolCallId: 'c1', toolName: 'lookup_order', input: '{"id":"1042"}' }],
    [{ type: 'text', text: 'It has shipped.' }],
  ];
  let n = 0;
  const mock = new MockLanguageModelV4({
    doGenerate: async (): Promise<LanguageModelV4GenerateResult> => {
      const content = steps[n++]!;
      const calls = content.some((c) => c.type === 'tool-call');
      return { content, finishReason: calls ? { unified: 'tool-calls', raw: 'tool_use' } : { unified: 'stop', raw: 'end_turn' }, usage, warnings: [] };
    },
  });
  const tools = {
    lookup_order: tool({ description: 'Look up an order', inputSchema: jsonSchema({ type: 'object', properties: { id: { type: 'string' } } }), execute: async () => 'shipped' }),
  };
  const model = wrapLanguageModel({ model: mock, middleware: autessaFirewall({ client: api.client, sessionId: 'readme-test' }) });
  await generateText({ model, tools, prompt: 'Where is order 1042?', stopWhen: isStepCount(3) });
  return new Set(api.phases());
}

beforeEach(() => sharedToolDefinitionCache.clear());

describe('README: what the middleware checks', () => {
  const heading = '## What the firewall middleware checks';

  it('comes before the quickstart', () => {
    expect(readme.indexOf(heading)).toBeGreaterThan(0);
    expect(readme.indexOf(heading)).toBeLessThan(readme.indexOf('## Quickstart'));
  });

  it('lists every point, and each "Yes" is one the middleware checks and each "No" one it does not', async () => {
    const rows = table(readme, heading);
    const point = (cell: string) => cell.replace(/[`*]/g, '').split(' ')[0]!;
    expect([...rows.keys()].map(point)).toEqual(POINTS);
    const checked = await phasesChecked();
    for (const [cell, answer] of rows) {
      if (answer.startsWith('Yes')) expect(checked, `${cell} is claimed`).toContain(point(cell));
      else expect(checked, `${cell} is not claimed`).not.toContain(point(cell));
    }
  });

  it('says audit-only only audits tool calls and replies', () => {
    const rows = table(readme, heading);
    for (const p of ['`TOOL_CALL`', '`FINAL_RESPONSE`']) {
      expect(readme).toMatch(new RegExp(`\\| ${p} \\|[^\\n]*audit-only'\` the [^\\n]*audit only`));
    }
    expect(rows.size).toBe(POINTS.length);
  });

  it('has the table of features that need more than one line, with sessions and subjectId', () => {
    const text = [...table(readme, '**Features that need more than one line**').values()].join('\n');
    expect(text).toContain('subjectId');
    expect(text).toContain('Never take it from the browser');
  });
});

describe('examples', () => {
  // A quoted literal right after `sessionId:` is a fixed session id. `'<...>'` placeholders are fine.
  const fixedId = /\bsessionId\s*:\s*['"`](?!<)/;
  const examples = readdirSync(join(root, 'examples')).filter((f) => f.endsWith('.ts'));

  it.each(examples)('%s uses no fixed session id', (f) => {
    expect(readFileSync(join(root, 'examples', f), 'utf8')).not.toMatch(fixedId);
  });

  it.each(['firewall.ts', 'tools.ts'])('%s sends a subjectId and a session id made per conversation', (f) => {
    const src = readFileSync(join(root, 'examples', f), 'utf8');
    expect(src).toMatch(/subjectId:\s*userId/);
    expect(src).toMatch(/sessionId:\s*conversationId/);
    expect(src).toMatch(/conversationId = randomUUID\(\)/);
  });

  it('the README code uses no fixed session id', () => {
    const code = [...readme.matchAll(/```ts\r?\n([\s\S]*?)```/g)].map((m) => m[1]).join('\n');
    expect(code).not.toMatch(fixedId);
    expect(code).toMatch(/subjectId/);
  });

  it('the quickstart wraps the model per request, not once for the whole server', () => {
    const start = readme.indexOf('## Quickstart');
    const quick = readme.slice(start, readme.indexOf('\n## ', start + 1));
    const code = /```ts\r?\n([\s\S]*?)```/.exec(quick)![1]!;
    // The wrap (with the user's ids) sits inside a function the request handler calls, not at module level.
    const wrap = code.indexOf('wrapLanguageModel(');
    const fn = code.search(/\bfunction\b|=>/);
    expect(fn).toBeGreaterThanOrEqual(0);
    expect(fn).toBeLessThan(wrap);
    expect(code).not.toMatch(/^const (userId|conversationId) =/m);
  });
});
