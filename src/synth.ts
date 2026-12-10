import type { ModelMessage } from 'ai';
import type { AutessaClient, AutessaClientOptions, PollOptions, TranscriptTurn } from '@autessa/core';
import {
  Synth,
  toEvalCases,
  type AutessaDbColumnDefinition,
  type EvalCase,
  type EvalMapping,
  type Row,
} from '@autessa/synth';

export interface AutessaSynthDatasetOptions {
  /** What the data is, in plain words: "customers asking a bike shop about late orders". Generates rows now. */
  description?: string;
  /** The columns to fill. Without them, Autessa proposes columns from the description first. */
  columns?: AutessaDbColumnDefinition[];
  /** How many rows (default 10). Keep it small; use a job for large sets. */
  rowCount?: number;
  /** A few example rows. */
  examples?: Row[];
  /**
   * Read the rows of an existing job instead of generating new ones. Waits until the job is ready for
   * review or done, then reads its staged batches.
   */
  jobId?: string;
  /** How to wait for a job. */
  poll?: PollOptions;
  /** Also turn the rows into test cases: which column holds the user's message, the expected outcome, and so on. */
  cases?: EvalMapping;
  /** An Autessa client, or client options. Defaults to env `AUTESSA_API_KEY`. */
  client?: AutessaClient | AutessaClientOptions;
  /** Use your own `Synth` instance (tests, shared clients). Wins over `client`. */
  synth?: Synth;
}

/** One test case: what `evals.grade` takes, plus the same conversation as AI SDK messages. */
export interface AutessaDatasetCase extends Omit<EvalCase, 'turns'> {
  /** The conversation as grading turns (`USER`, `ASSISTANT`). */
  turns: TranscriptTurn[];
  /** The case's turns as AI SDK messages, ready for `generateText({ messages })`. */
  messages: ModelMessage[];
}

export interface AutessaSynthDataset {
  /** Plain rows, one value per column. */
  rows: Row[];
  /** Test cases, when `cases` was given. */
  cases: AutessaDatasetCase[];
}

/** Upper bound on batches read from one job, so a misbehaving server can't loop forever. */
const MAX_BATCHES = 1000;

async function jobRows(synth: Synth, jobId: string, poll: PollOptions | undefined): Promise<Row[]> {
  await synth.waitForJob(jobId, poll ?? {});
  const rows: Row[] = [];
  let batchIndex: number | undefined = 0;
  for (let i = 0; i < MAX_BATCHES && batchIndex !== undefined; i++) {
    const page = await synth.preview(jobId, { batchIndex });
    rows.push(...page.rows);
    const next: number | undefined = page.nextBatchIndex;
    batchIndex = next !== undefined && next > batchIndex && page.rows.length ? next : undefined;
  }
  return rows;
}

/**
 * Synthetic test data from Autessa, ready to drive `generateText` tests. Every row is made up, so no
 * customer data goes into your tests.
 *
 *   const { cases } = await autessaSynthDataset({
 *     description: 'customers asking a bike shop about late orders, with what a good answer does',
 *     cases: { user: 'question', expectedOutcome: 'expected', agentInstructions: 'You help with orders.' },
 *   });
 *   for (const c of cases) await generateText({ model, messages: c.messages });
 */
export async function autessaSynthDataset(options: AutessaSynthDatasetOptions): Promise<AutessaSynthDataset> {
  const synth = options.synth ?? new Synth(options.client);
  let rows: Row[];
  if (options.jobId) {
    rows = await jobRows(synth, options.jobId, options.poll);
  } else {
    if (!options.description && !options.columns) {
      throw new Error('Pass a description (or columns) to generate rows, or a jobId to read a job.');
    }
    let columns = options.columns;
    if (!columns && options.description) {
      const { schema } = await synth.proposeSchema({
        description: options.description,
        ...(options.examples ? { examples: options.examples } : {}),
      });
      columns = schema.columnDefinitions;
    }
    const res = await synth.generate({
      ...(options.description ? { description: options.description } : {}),
      ...(columns ? { columns } : {}),
      rowCount: options.rowCount ?? 10,
      ...(options.examples ? { examples: options.examples } : {}),
    });
    rows = res.rows;
  }
  const cases = options.cases
    ? toEvalCases(rows, options.cases).map((c) => ({
        ...c,
        turns: c.turns.map((t) => ({ role: t.role.toUpperCase(), content: t.content })),
        messages: c.turns.map((t): ModelMessage => ({ role: t.role.toLowerCase() as 'user' | 'assistant', content: t.content })),
      }))
    : [];
  return { rows, cases };
}
