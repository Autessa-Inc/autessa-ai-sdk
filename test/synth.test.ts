import { describe, expect, it } from 'vitest';
import { generateText } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { autessaSynthDataset } from '../src/index';
import { fakeAutessa } from './fakeAutessa';

const columns = [
  { columnName: 'question', columnType: 'TEXT' },
  { columnName: 'expected', columnType: 'TEXT' },
];
// Synthetic rows only: invented order numbers.
const rows = [
  { question: { textValue: 'Where is order 1042?' }, expected: { textValue: 'Gives the order status.' } },
  { question: { textValue: 'Can I change the address on order 2077?' }, expected: { textValue: 'Explains how to change the address.' } },
];

describe('autessaSynthDataset', () => {
  it('proposes columns, generates rows and turns them into test cases', async () => {
    const api = fakeAutessa({
      routes: {
        '/clients/synthetic-data/schema/propose': () => ({ schema: { columnDefinitions: columns } }),
        '/clients/synthetic-data/generate': () => ({ rows, rowCount: 2, rejectedRowCount: 0 }),
      },
    });
    const ds = await autessaSynthDataset({
      client: api.client,
      description: 'customers asking a bike shop about orders',
      rowCount: 2,
      cases: { user: 'question', expectedOutcome: 'expected', agentInstructions: 'You help with orders.' },
    });
    expect(ds.rows).toEqual([
      { question: 'Where is order 1042?', expected: 'Gives the order status.' },
      { question: 'Can I change the address on order 2077?', expected: 'Explains how to change the address.' },
    ]);
    const gen = api.calls.find((c) => c.path === '/clients/synthetic-data/generate')!;
    expect(gen.body).toEqual({ description: 'customers asking a bike shop about orders', columnDefinitions: columns, rowCount: 2 });
    expect(ds.cases[0]).toEqual({
      agentInstructions: 'You help with orders.',
      turns: [{ role: 'USER', content: 'Where is order 1042?' }],
      expectedOutcome: 'Gives the order status.',
      messages: [{ role: 'user', content: 'Where is order 1042?' }],
    });

    // The cases drive generateText directly.
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: 'text', text: 'It shipped.' }],
        finishReason: { unified: 'stop', raw: 'end_turn' },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      },
    });
    const r = await generateText({ model, messages: ds.cases[0]!.messages });
    expect(r.text).toBe('It shipped.');
  });

  it('skips the schema step when columns are given, and returns no cases without a mapping', async () => {
    const api = fakeAutessa({ routes: { '/clients/synthetic-data/generate': () => ({ rows }) } });
    const ds = await autessaSynthDataset({ client: api.client, columns: columns as never });
    expect(api.calls.map((c) => c.path)).toEqual(['/clients/synthetic-data/generate']);
    expect(api.calls[0]!.body.rowCount).toBe(10);
    expect(ds.cases).toEqual([]);
  });

  it('reads every staged batch of an existing job', async () => {
    const api = fakeAutessa({
      routes: {
        '/clients/synthetic-data/jobs/job_7': () => ({ job: { jobId: 'job_7', status: 'AWAITING_REVIEW' } }),
        '/clients/synthetic-data/jobs/job_7/preview': (_b, url) => {
          const i = Number(url.searchParams.get('batchIndex'));
          return { batchIndex: i, ...(i === 0 ? { nextBatchIndex: 1 } : {}), rows: [rows[i]] };
        },
      },
    });
    const ds = await autessaSynthDataset({ client: api.client, jobId: 'job_7', cases: { user: 'question', agentInstructions: 'You help with orders.' } });
    expect(ds.rows.map((r) => r['question'])).toEqual(['Where is order 1042?', 'Can I change the address on order 2077?']);
    expect(ds.cases.map((c) => c.turns[0]!.content)).toEqual(['Where is order 1042?', 'Can I change the address on order 2077?']);
    expect(api.calls.filter((c) => c.path.endsWith('/preview'))).toHaveLength(2);
  });

  it('asks for a description or a job', async () => {
    await expect(autessaSynthDataset({ client: fakeAutessa().client })).rejects.toThrow(/description/);
  });
});
