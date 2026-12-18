/** Scripted models for tests. */
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from '@ai-sdk/provider';

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

export const textStream = (text: string): LanguageModelV4StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't1' },
  { type: 'text-delta', id: 't1', delta: text },
  { type: 'text-end', id: 't1' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' }, usage },
];

/** A model that streams the next of `answers` on each call, and the last one after that. */
export function streams(...answers: LanguageModelV4StreamPart[][]): MockLanguageModelV4 {
  let n = 0;
  return new MockLanguageModelV4({ doStream: async () => ({ stream: convertArrayToReadableStream(answers[Math.min(n++, answers.length - 1)]!) }) });
}

/** A verdict function that gives the next of `verdicts` on each check, and the last one after that. */
export function inTurn(...verdicts: unknown[]): () => unknown {
  let n = 0;
  return () => verdicts[Math.min(n++, verdicts.length - 1)];
}

/** The tool results in the prompt of one model call, by tool call id. */
export function resultsSeen(call: LanguageModelV4CallOptions | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const m of call?.prompt ?? []) {
    if (m.role !== 'tool') continue;
    for (const p of m.content) if (p.type === 'tool-result') out[p.toolCallId] = (p.output as { value?: unknown }).value;
  }
  return out;
}
