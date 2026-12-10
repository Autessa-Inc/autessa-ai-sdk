import { jsonSchema, tool, type ToolSet } from 'ai';
import type { AutessaClient, AutessaClientOptions } from '@autessa/core';
import { AutessaCards, cardTools, type CardToolsOptions } from '@autessa/cards';

export interface AutessaCardToolsOptions extends CardToolsOptions {
  /** An Autessa client, or client options. Defaults to env `AUTESSA_API_KEY`: a key with "Pay with Agent Cards" and a card bound to it. */
  client?: AutessaClient | AutessaClientOptions;
  /** Use your own `AutessaCards` instance (tests, shared clients). Wins over `client`. */
  cards?: AutessaCards;
}

/**
 * Agent Cards as AI SDK tools: the model asks to pay (a purchase, a subscription or a bill), checks the
 * decision, and lists cards, balances and vendors. Every result is short plain text built from masked
 * summaries, so a card number never reaches the model; your own checkout code gets the approved card with
 * `cards.cardDetails(requestId)`.
 *
 *   const tools = { ...autessaCardTools(), checkout: myCheckoutTool };
 *   await generateText({ model, tools, stopWhen: stepCountIs(8), prompt: 'Order 10 reams of copy paper from Staples.' });
 */
export function autessaCardTools(options: AutessaCardToolsOptions = {}): ToolSet {
  const { client, cards: given, ...toolOptions } = options;
  const cards = given ?? new AutessaCards(client);
  const set: ToolSet = {};
  for (const t of cardTools(cards, toolOptions)) {
    set[t.name] = tool({
      title: t.title,
      description: t.description,
      inputSchema: jsonSchema<Record<string, unknown>>(t.inputSchema as Parameters<typeof jsonSchema>[0]),
      // Refused requests come back as text the model can act on; key, permission and server errors throw,
      // which the AI SDK reports as a tool-error.
      execute: (input: Record<string, unknown>, { abortSignal }: { abortSignal?: AbortSignal }) =>
        t.run(input ?? {}, abortSignal ? { signal: abortSignal } : {}),
    });
  }
  return set;
}
