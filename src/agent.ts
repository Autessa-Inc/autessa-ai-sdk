import { jsonSchema, tool, type Tool } from 'ai';
import { AutessaError, type AutessaClient, type AutessaClientOptions } from '@autessa/core';
import { Agents, type SendOptions } from '@autessa/agents';
import { resolveMissingSession, sessionWhenMissing, type MissingSession } from './session';

export interface AutessaAgentToolOptions {
  /** The deployed Autessa agent to call. Your key must be allowed to use it. */
  agentId: string;
  /** What the agent does, for the model choosing tools. Be specific: the model reads this to decide when to call it. */
  description?: string;
  /** An Autessa client, or client options. Defaults to env `AUTESSA_API_KEY`. */
  client?: AutessaClient | AutessaClientOptions;
  /**
   * Ties the agent conversation to yours. Every call with the same session id continues one Autessa
   * conversation. Create one tool per conversation. The agent's tools see it as the `externalId` environment
   * variable. With none, see `missingSession`.
   */
  sessionId?: string;
  /**
   * What to do when there is no `sessionId`. `refuse` (default) throws a `TypeError` before the agent is called.
   * `per_call` sends a new `externalId` with every message (and warns once per process).
   */
  missingSession?: MissingSession;
  /** Extra values the agent's tools see as environment variables. */
  metadata?: Record<string, string | number | boolean>;
  /** Values for the agent's prompt template variables, sent on every turn. */
  promptTemplateVariables?: Record<string, string>;
  /** Use your own `Agents` instance (tests, shared clients). Wins over `client`. */
  agents?: Agents;
}

/** What the model gets back from the agent. */
export interface AutessaAgentToolOutput {
  /** The agent's reply text. */
  reply?: string;
  /** The Autessa conversation, for your logs. */
  conversationId?: string;
  /** Set when the call failed. The model sees it, so it can explain or try something else. */
  error?: string;
  /** A plain-language next step, when there is one. */
  hint?: string;
}

/** An AI SDK tool that hands a message to a deployed Autessa agent. Call `reset()` to start a new conversation. */
export type AutessaAgentTool = Tool<{ message: string }, AutessaAgentToolOutput> & {
  /** The conversation this tool continues, once the first call has started it. */
  conversationId(): Promise<string | undefined>;
  /** Forget the conversation: the next call starts a new one. */
  reset(): void;
};

/**
 * One of your deployed Autessa agents as an AI SDK tool. Your model writes a message; the agent answers
 * with its own instructions, tools and firewall policy. Calls in one session continue one conversation.
 *
 *   const billing = autessaAgentTool({ agentId: 'ag_123', description: 'Answers billing questions' });
 *   await generateText({ model, tools: { billing }, prompt: 'Why was I charged twice?' });
 */
export function autessaAgentTool(options: AutessaAgentToolOptions): AutessaAgentTool {
  const agents = options.agents ?? new Agents(options.client);
  const missingSession = resolveMissingSession(options.missingSession);
  let conversation: Promise<string> | undefined;

  const session = () =>
    options.sessionId
      ? Promise.resolve(options.sessionId)
      : sessionWhenMissing(missingSession, 'Pass sessionId: <your conversation id> to autessaAgentTool().');

  const environment = async (): Promise<Record<string, string>> => {
    const env: Record<string, string> = { externalId: await session() };
    for (const [k, v] of Object.entries(options.metadata ?? {})) env[k] = String(v);
    return env;
  };

  const sendOptions = (): SendOptions =>
    options.promptTemplateVariables ? { promptTemplateVariables: options.promptTemplateVariables } : {};

  // The first call opens the conversation; calls that arrive while it opens wait for it, so one session never
  // opens two. A failed open is forgotten, so the next call tries again.
  const send = async (message: string) => {
    const env = await environment(); // before the agent is called, so a missing session id stops here
    if (!conversation) {
      const opened = agents.create(options.agentId);
      conversation = opened;
      opened.catch(() => {
        if (conversation === opened) conversation = undefined;
      });
      const id = await opened;
      return agents.send(id, message, { ...sendOptions(), environmentVariables: env }, options.agentId);
    }
    const again = missingSession === 'per_call' && !options.sessionId ? { environmentVariables: env } : {};
    return agents.send(await conversation, message, { ...sendOptions(), ...again }, options.agentId);
  };

  const t = tool({
    description:
      options.description ??
      'Ask a specialist Autessa agent. Send it one message; it replies in the same conversation each time.',
    inputSchema: jsonSchema<{ message: string }>({
      type: 'object',
      properties: { message: { type: 'string', description: 'What to say to the agent.' } },
      required: ['message'],
      additionalProperties: false,
    }),
    execute: async ({ message }): Promise<AutessaAgentToolOutput> => {
      try {
        const r = await send(message);
        return { reply: r.reply, conversationId: r.conversationId };
      } catch (e) {
        // Errors go back to the model as data, so it can explain or try something else.
        if (e instanceof AutessaError) return { error: e.message, ...(e.hint ? { hint: e.hint } : {}) };
        throw e;
      }
    },
  });

  return Object.assign(t, {
    conversationId: async () => (conversation ? conversation.catch(() => undefined) : undefined),
    reset: () => {
      conversation = undefined;
    },
  }) as AutessaAgentTool;
}
