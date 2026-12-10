import type { ModelMessage } from 'ai';
import type { AutessaClient, AutessaClientOptions, EvalGradeResponse, TranscriptTurn } from '@autessa/core';
import { Evals } from '@autessa/evals';

type MaybePromise<T> = T | PromiseLike<T>;

/** The part of a `generateText` or `streamText` result this needs. */
export interface GenerationLike {
  /** The messages the model and tools added in this run, across every step. */
  responseMessages?: MaybePromise<readonly ModelMessage[]>;
  /** The final step's response, used when there are no `responseMessages`. */
  response?: MaybePromise<{ messages?: readonly ModelMessage[] }>;
  /** The final text, used when the result carries no messages. */
  text?: MaybePromise<string>;
}

export interface GradeGenerationOptions {
  /** The `generateText` or `streamText` result. */
  result: GenerationLike;
  /** The prompt you passed to `generateText`. */
  prompt?: string | readonly ModelMessage[];
  /** The messages you passed to `generateText`. */
  messages?: readonly ModelMessage[];
  /** The system prompt you passed. Used as `agentInstructions` when you don't give those. */
  system?: string;
  /** What the assistant was told to do. Default: the system prompt (or system messages). */
  agentInstructions?: string;
  /** Plain-English success criteria; when set, it decides pass or fail. */
  expectedOutcome?: string;
  /** Optional grading guidance. */
  evaluationNotes?: string;
  /** An Autessa client, or client options. Defaults to env `AUTESSA_API_KEY`. */
  client?: AutessaClient | AutessaClientOptions;
  /** Use your own `Evals` instance (tests, shared clients). Wins over `client`. */
  evals?: Evals;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p): p is { type: 'text'; text: string } => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
}

/** Tool arguments as the grader takes them: one string per argument. */
function argumentsOf(input: unknown): Record<string, string> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return input === undefined ? {} : { input: typeof input === 'string' ? input : JSON.stringify(input) };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  return out;
}

function resultOf(output: unknown): string {
  const o = output as { type?: string; value?: unknown; reason?: string } | undefined;
  switch (o?.type) {
    case 'text':
    case 'error-text':
      return String(o.value ?? '');
    case 'json':
    case 'error-json':
      return JSON.stringify(o.value ?? null);
    case 'execution-denied':
      return o.reason ? `Not run: ${o.reason}` : 'Not run: the call was denied.';
    case 'content':
      return textOf(o.value);
    default:
      return typeof output === 'string' ? output : JSON.stringify(output ?? null);
  }
}

/**
 * AI SDK messages as grading turns: user and assistant text, each tool call (`TOOL_CALL`) and each tool
 * result (`TOOL_RESULT`), in order. System messages are left out (they are the instructions).
 */
export function toEvalTurns(messages: readonly ModelMessage[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const content = textOf(m.content);
      if (content) turns.push({ role: 'USER', content });
    } else if (m.role === 'assistant') {
      if (typeof m.content === 'string') {
        if (m.content) turns.push({ role: 'ASSISTANT', content: m.content });
        continue;
      }
      let text = '';
      const flush = () => {
        if (text) turns.push({ role: 'ASSISTANT', content: text });
        text = '';
      };
      for (const p of m.content) {
        if (p.type === 'text') text += p.text;
        else if (p.type === 'tool-call') {
          flush();
          turns.push({ role: 'TOOL_CALL', toolName: p.toolName, arguments: argumentsOf(p.input) });
        } else if (p.type === 'tool-result') {
          flush();
          turns.push({ role: 'TOOL_RESULT', toolName: p.toolName, result: resultOf(p.output) });
        }
      }
      flush();
    } else if (m.role === 'tool') {
      for (const p of m.content) {
        if (p.type === 'tool-result') turns.push({ role: 'TOOL_RESULT', toolName: p.toolName, result: resultOf(p.output) });
      }
    }
  }
  return turns;
}

function systemOf(messages: readonly ModelMessage[]): string {
  return messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Grades a `generateText` run with Autessa evaluations: the user's input, the assistant's replies, and
 * every tool call and result along the way.
 *
 *   const result = await generateText({ model, tools, system, prompt });
 *   const { passed } = await gradeGeneration({ result, system, prompt, expectedOutcome: 'Gives the order status.' });
 */
export async function gradeGeneration(options: GradeGenerationOptions): Promise<EvalGradeResponse> {
  const input: readonly ModelMessage[] =
    typeof options.prompt === 'string'
      ? [{ role: 'user', content: options.prompt }]
      : [...(options.messages ?? []), ...(options.prompt ?? [])];
  const r = options.result;
  let output = await r.responseMessages;
  if (!output?.length) output = (await r.response)?.messages;
  let produced: TranscriptTurn[] = output?.length ? toEvalTurns(output) : [];
  if (!produced.length) {
    const text = await r.text;
    if (text) produced = [{ role: 'ASSISTANT', content: text }];
  }
  const turns = [...toEvalTurns(input), ...produced];
  const agentInstructions = options.agentInstructions ?? (options.system || systemOf(input));
  if (!agentInstructions) {
    throw new Error('Pass agentInstructions (what the assistant was told to do), or the system prompt you used.');
  }
  if (!turns.length) throw new Error('Nothing to grade: pass the prompt or messages along with the result.');
  const evals = options.evals ?? new Evals(options.client);
  return evals.grade({
    agentInstructions,
    turns,
    ...(options.expectedOutcome ? { expectedOutcome: options.expectedOutcome } : {}),
    ...(options.evaluationNotes ? { evaluationNotes: options.evaluationNotes } : {}),
  });
}
