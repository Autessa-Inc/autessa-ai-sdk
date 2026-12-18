import { jsonSchema, tool, type ToolSet } from 'ai';
import {
  AutessaError,
  type AgentTool,
  type AutessaClient,
  type AutessaClientOptions,
  invokeAgentToolRaw,
  listAgentTools,
  randomUUID,
  resolveClient,
} from '@autessa/core';
import { Firewall } from '@autessa/firewall';
import { cacheScope, screenDefinitions, sharedToolDefinitionCache, type ToolDefinitionCache } from './definitions';

export interface AutessaToolsOptions {
  /** An Autessa client, or client options. Defaults to env `AUTESSA_API_KEY`. */
  client?: AutessaClient | AutessaClientOptions;
  /** The Firewall for the definition check. Pass the one `autessaFirewall()` uses, so both share its sessions. */
  firewall?: Firewall;
  /** Which tools to load: built-in feature tools, your company's tools, or both (default). */
  include?: ReadonlyArray<'builtin' | 'tenant'>;
  /** Only these tool names. */
  only?: readonly string[];
  /** Skip these tool names. */
  exclude?: readonly string[];
  /**
   * Your conversation id, for firewall checks and history. Optional: without it the definitions are checked under a
   * new id.
   */
  sessionId?: string;
  /** Your id for the signed-in person, for the definition check. Pass the same one as the middleware. */
  subjectId?: string;
  /** Check the tool definitions with the firewall and drop blocked ones. Default true. */
  inspectDefinitions?: boolean;
  /** Firewall policy for the definition check. */
  policyName?: string;
  /**
   * Where tool-definition verdicts are remembered. Default: the cache shared with `autessaFirewall()`, so
   * the firewall middleware does not check these definitions again.
   */
  toolDefinitionCache?: ToolDefinitionCache;
}

/**
 * HTTP statuses Autessa uses when it rejects a tool call's input (a bad argument, an unknown id, a conflict).
 * Those come back to the model as `{ error }`; key, permission, budget, rate-limit and server errors throw.
 */
const INPUT_ERROR_STATUSES = new Set([400, 404, 409, 422]);

/**
 * Loads your Autessa agent tools (search, Drive, SMS, email, approvals, and your own tools)
 * in AI SDK tool format.
 *
 *   const tools = await autessaTools();
 *   await generateText({ model, tools, prompt: 'Text +15555550123 that the order shipped' });
 */
export async function autessaTools(options: AutessaToolsOptions = {}): Promise<ToolSet> {
  const client = resolveClient(options.client ?? options.firewall?.client, 'ai-sdk');
  let list: AgentTool[] = await listAgentTools(client, options.include ? { include: options.include } : {});
  if (options.only) list = list.filter((t) => options.only!.includes(t.name));
  if (options.exclude) list = list.filter((t) => !options.exclude!.includes(t.name));

  if (options.inspectDefinitions !== false && list.length) {
    const defs = list.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, server: 'autessa' }));
    const firewall = options.firewall ?? new Firewall(client);
    const sessionId = options.sessionId ?? (await randomUUID());
    const blocked = await screenDefinitions(
      options.toolDefinitionCache ?? sharedToolDefinitionCache,
      await cacheScope(client, options.policyName),
      defs,
      (unseen) =>
        firewall.checkToolDefinitions(sessionId, unseen as never, {
          ...(options.policyName ? { policyName: options.policyName } : {}),
          ...(options.subjectId ? { subjectId: options.subjectId } : {}),
        }),
    );
    list = list.filter((t) => !blocked.has(t.name));
  }

  const set: ToolSet = {};
  for (const t of list) {
    set[t.name] = tool({
      ...(t.title ? { title: t.title } : {}),
      description: t.description,
      inputSchema: jsonSchema<Record<string, unknown>>(t.inputSchema as Parameters<typeof jsonSchema>[0]),
      execute: async (input: Record<string, unknown>, { abortSignal }: { abortSignal?: AbortSignal }) => {
        let res;
        try {
          res = await invokeAgentToolRaw(client, t.name, input ?? {}, {
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            ...(abortSignal ? { signal: abortSignal } : {}),
          });
        } catch (err) {
          // Autessa rejected the call's input (a bad argument, an unknown id): the model can fix that.
          if (err instanceof AutessaError && INPUT_ERROR_STATUSES.has(err.status)) return { error: err.message };
          throw err;
        }
        // Errors go back to the model as data, so it can explain or try something else.
        return res.isError ? { error: res.output ?? 'The tool reported an error.' } : res.output;
      },
    });
  }
  return set;
}
