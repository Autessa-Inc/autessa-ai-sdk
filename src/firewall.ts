import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4FunctionTool,
  LanguageModelV4GenerateResult,
  LanguageModelV4Message,
  LanguageModelV4Middleware,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';
import { type AutessaClient, type AutessaClientOptions, FIREWALL_ACTION_TEXTS, sha256Hex } from '@autessa/core';
import {
  DEFAULT_SAFE_REPLY,
  Firewall,
  decide,
  failModeApplies,
  safeReplyOf,
  withheldToolNames,
  type FirewallDecision,
  type FirewallProfile,
  type InspectRequest,
  type InspectResponse,
  type Phase,
} from '@autessa/firewall';
import { cacheScope, screenDefinitions, sharedToolDefinitionCache, type ToolDefinitionCache } from './definitions';
import { passesChallenge, type OnChallenge } from './challenge';
import { resolveMissingSession, sessionWhenMissing, type MissingSession } from './session';
import { MemorySessionStore, type SessionStore } from './store';

/** One firewall decision, reported through `onVerdict`. */
export interface VerdictEvent {
  phase: Phase;
  sessionId: string;
  verdict: InspectResponse;
  /** The tool involved (TOOL_CALL and TOOL_RESULT). */
  toolName?: string;
  /** Tools withheld from the model (TOOL_DEFINITIONS). */
  blockedTools?: string[];
}

/** How a streamed reply is checked. See `AutessaFirewallOptions.streamMode`. */
export type StreamMode = 'buffer' | 'audit-only';

export interface AutessaFirewallOptions {
  /** An Autessa client, or client options. Defaults to env `AUTESSA_API_KEY`. */
  client?: AutessaClient | AutessaClientOptions;
  /** Shortcut for `client: { apiKey }`. */
  apiKey?: string;
  /**
   * Use an existing Firewall instead of building one. Build one for the whole server and pass it to every middleware:
   * it keeps the signed session ids, so a conversation is started once and not on every request. It also takes the
   * session settings: `new Firewall(client, { sessions: { secret, environment } })`.
   */
  firewall?: Firewall;
  /**
   * Your id for the conversation, from your server's records. Never take it from the browser. Default:
   * `providerOptions.autessa.sessionId` on the call. The firewall gets a signed id made from it. A placeholder such as
   * `demo`, and an id under 8 bytes, throws. With none, see `missingSession`.
   */
  sessionId?: string | ((params: LanguageModelV4CallOptions) => string | undefined);
  /**
   * What to do when the call has no conversation id. `refuse` (default) throws a `TypeError` before any firewall
   * request. `per_call` checks each call as a new conversation (and warns once per process): tries and approvals
   * don't carry over, and a tool call that needs an approval is stopped without waiting for one.
   */
  missingSession?: MissingSession;
  /** Firewall policy to apply. Default: your company's default policy. */
  policyName?: string;
  /** Your id for the signed-in person the conversation is about. Sent with every check. Verification needs it. */
  subjectId?: string;
  /** Which detection layers run: `fast`, `balanced` or `thorough`. */
  profile?: FirewallProfile;
  /** What the person sees when something is stopped and the server sends no reply of its own. */
  safeReply?: string;
  /**
   * Streaming: `buffer` (default) holds the reply until it is checked, so a stopped reply is never shown and a
   * stopped tool call never runs.
   *
   * `audit-only` streams immediately and checks only at the end, to record what the policy says. Nothing is
   * stopped or replaced: a stopped reply has already been shown, and **stopped tool calls run**. Use it only where
   * that is acceptable. A check that can't be made ends the stream with an `error` part unless `failOpen` covers it.
   * (The user's message, tool results and tool definitions are still checked and enforced before the model, as in
   * `buffer`.)
   */
  streamMode?: StreamMode;
  /** Check tool definitions (preview `TOOL_DEFINITIONS` phase) and leave out the tools the firewall withholds. Default true. */
  inspectToolDefinitions?: boolean;
  /** The name recorded as the tools' source. Default `ai-sdk`. */
  toolServer?: string;
  /**
   * Tools that need a verified person, by name. `gatedTools`, `sensitiveTools` and `toolTypes` can only add
   * protection: when the policy has a setting for the tool, the policy's is used.
   */
  gatedTools?: readonly string[];
  /** Tools that return sensitive records, by name. */
  sensitiveTools?: readonly string[];
  /** The kind of a tool, by name, for example `{ send_invoice: 'SEND_EMAIL' }`. */
  toolTypes?: Readonly<Record<string, string>>;
  /**
   * Where tool-definition verdicts are remembered. Default: the cache shared with `autessaTools()`, so a
   * definition is checked once per API key and policy.
   */
  toolDefinitionCache?: ToolDefinitionCache;
  /** Turn individual checks off. All are on by default. */
  checks?: { userInput?: boolean; toolResults?: boolean; toolCalls?: boolean; finalResponse?: boolean };
  /** Called with every verdict. */
  onVerdict?: (event: VerdictEvent) => void | Promise<void>;
  /**
   * A check that can't be made fails the call, so nothing goes through unchecked. `true` continues without the check,
   * but only when Autessa can't be reached, times out, is overloaded or fails. Every other error fails the call
   * either way: a problem with the key, the account or the session id, a refused request, or an answer that isn't a
   * verdict.
   */
  failOpen?: boolean;
  /**
   * Longest a single check may take, in milliseconds, retries included. Default: the client's own timeout
   * (30 s per attempt). Running out of time counts as Autessa not answering (see `failOpen`).
   */
  timeout?: number;
  /**
   * Lets the person verify when the firewall asks for it (CHALLENGE) on the user's message or on a tool call. Show
   * your own masked input and return what was typed (or `null` to cancel). The answer is sent to Autessa's verify
   * endpoint only; it is never added to the prompt or reported to `onVerdict`. When it passes, the step is checked
   * again and the new verdict decides. Without this hook, or without a pass, the step is stopped.
   */
  onChallenge?: OnChallenge;
  /**
   * Where the middleware remembers, per session, which earlier user messages and tool results were stopped or masked,
   * so they stay replaced on later calls. Default: in memory, in this middleware instance (at most 1,000 sessions, the
   * least recently used forgotten first). Pass a shared store to keep it across server instances, restarts and a
   * middleware built per request.
   */
  store?: SessionStore;
}

/** How many times in one step the model is asked again after its tool calls were stopped. */
const MAX_ROUNDS = 3;

/** What a stopped user message becomes in the prompt on later calls, when the server sent no text for it. */
export const REMOVED_PLACEHOLDER = FIREWALL_ACTION_TEXTS['messageRemoved']!;

/**
 * The firewall's masked text (`redactedText`), to use in place of the original. Undefined when there is none, and in
 * monitor mode (`enforced: false`), where nothing is changed.
 */
export function redactedTextOf(verdict: Pick<InspectResponse, 'enforced' | 'redactedText'> | null | undefined): string | undefined {
  if (!verdict || verdict.enforced === false) return undefined;
  const text = verdict.redactedText;
  return typeof text === 'string' && text.trim() ? text : undefined;
}

/** How many sessions are remembered: by the default store, and for withheld tools. */
const MAX_SESSIONS = 1000;

/**
 * How many replaced user messages, and how many replaced tool results, one session remembers (the oldest is forgotten
 * first). Per session, so traffic in other conversations never pushes a session's entries out.
 */
const MAX_REMEMBERED_PER_SESSION = 500;

/** What to send the model instead of a user message. `stopped`: the whole message is replaced, files included. */
interface UserRewrite {
  text: string;
  stopped?: boolean;
}

/**
 * What one session remembers: what to send the model instead of a user message that was stopped or masked, keyed by a
 * hash of the message's text; and the same for tool results, keyed by tool call id.
 */
interface SessionRewrites {
  user: Map<string, UserRewrite>;
  tool: Map<string, LanguageModelV4ToolResultOutput>;
}

const ZERO_USAGE: LanguageModelV4Usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

const FILTERED: LanguageModelV4FinishReason = { unified: 'content-filter', raw: 'autessa-firewall' };

/**
 * The verdict reported (through `onVerdict`) for a call to a tool that was withheld at TOOL_DEFINITIONS earlier in
 * the same session. Made here, without asking the server: the same reason the server gives for such a call.
 */
export const TOOL_WITHHELD_VERDICT: InspectResponse = Object.freeze({
  action: 'BLOCK',
  enforced: true,
  reasons: ['TOOL_WITHHELD'],
}) as InspectResponse;

/** One model call. */
interface Turn {
  sessionId: string;
  /** The app gave the conversation id, so a later call can carry on in the same conversation. */
  ownConversation: boolean;
  /** Set when the user's message was stopped: the model is not called, and this is the reply. */
  shortCircuit?: string;
}

/** One check, before its conversation id is added. */
type Step = Omit<InspectRequest, 'sessionId'>;

/** What to do with a step, and the masked text to use when it goes ahead. */
interface Outcome {
  decision: FirewallDecision;
  masked?: string;
}

const GO_AHEAD: FirewallDecision = { proceed: true, stopTurn: false, withheldTools: [] };

type ToolCallContent = Extract<LanguageModelV4Content, { type: 'tool-call' }>;

/** A tool call that doesn't run, and what the model gets as its result. */
interface StoppedCall {
  call: ToolCallContent;
  result: string;
}

/** What the checks of the model's answer came to. */
interface Screened {
  stopped: StoppedCall[];
  /** Show this instead of the model's text. */
  text?: string;
  /** The reply was stopped, not only masked. */
  replyStopped: boolean;
}

function textOf(parts: ReadonlyArray<{ type: string }>): string {
  return (parts as ReadonlyArray<{ type: string; text?: unknown }>)
    .filter((p) => p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');
}

function parseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** A tool call the AI SDK or the app runs. The provider has already run the others. */
const isRunnable = (c: LanguageModelV4Content): c is ToolCallContent => c.type === 'tool-call' && !c.providerExecuted;

/**
 * Autessa AI Application Firewall as AI SDK middleware. Works with any model provider.
 *
 *   const middleware = autessaFirewall({ sessionId: conversationId, subjectId: userId });
 *   const model = wrapLanguageModel({ model: anthropic('claude-sonnet-4-5'), middleware });
 */
export function autessaFirewall(options: AutessaFirewallOptions = {}): LanguageModelV4Middleware {
  const firewall =
    options.firewall ?? new Firewall(options.client ?? (options.apiKey ? { apiKey: options.apiKey } : undefined));
  const safeReply = options.safeReply ?? DEFAULT_SAFE_REPLY;
  const checks = { userInput: true, toolResults: true, toolCalls: true, finalResponse: true, ...(options.checks ?? {}) };
  const checksDefinitions = options.inspectToolDefinitions !== false;
  const toolServer = options.toolServer ?? 'ai-sdk';
  const missingSession = resolveMissingSession(options.missingSession);
  const turns = new WeakMap<object, Turn>();
  const definitionCache = options.toolDefinitionCache ?? sharedToolDefinitionCache;
  let scope: Promise<string> | undefined;

  /** Ids this middleware made for calls without a conversation id. Only these are read back from the prompt. */
  const ownIds = new Set<string>();

  /**
   * Calls stopped in a step whose other calls were allowed to run, by session and allowed call id. The steps after it
   * get them back in the prompt, with their results.
   */
  const stoppedBeside = new Map<string, StoppedCall[]>();
  const besideKey = (turn: Turn, toolCallId: string) => `${turn.sessionId}\u0000${toolCallId}`;

  /**
   * Holds each session's {@link SessionRewrites} under `autessa:rewrites:<sessionId>`. Your app keeps its own history,
   * so the stopped or unmasked text comes back on every later call; this is how it is swapped out.
   */
  const store: SessionStore = options.store ?? new MemorySessionStore(MAX_SESSIONS);
  const rewritesKey = (sessionId: string) => `autessa:rewrites:${sessionId}`;

  async function loadRewrites(sessionId: string): Promise<SessionRewrites> {
    const raw = await store.get(rewritesKey(sessionId));
    const entries = (v: unknown) => (Array.isArray(v) ? v.filter((e): e is [string, never] => Array.isArray(e) && typeof e[0] === 'string') : []);
    try {
      const saved = raw ? (JSON.parse(raw) as { user?: unknown; tool?: unknown }) : {};
      return { user: new Map(entries(saved.user)), tool: new Map(entries(saved.tool)) };
    } catch {
      return { user: new Map(), tool: new Map() };
    }
  }

  async function saveRewrites(sessionId: string, rewrites: SessionRewrites): Promise<void> {
    await store.set(rewritesKey(sessionId), JSON.stringify({ user: [...rewrites.user], tool: [...rewrites.tool] }));
  }

  /**
   * Session id -> tools withheld from the model at TOOL_DEFINITIONS in that session (lower case, as the server
   * compares them). A call to one is refused.
   */
  const withheldBySession = new Map<string, Set<string>>();

  /**
   * After a definitions check, as the server does: the tools it was sent are forgotten (one that now passes can be
   * called again), then the ones it withheld are remembered.
   */
  function rememberWithheld(sessionId: string, sent: ReadonlyArray<string>, withheld: ReadonlySet<string>): void {
    const known = withheldBySession.get(sessionId);
    if (!known && !withheld.size) return;
    const next = known ?? new Set<string>();
    for (const n of sent) next.delete(n.toLowerCase());
    for (const n of withheld) next.add(n.toLowerCase());
    withheldBySession.delete(sessionId);
    if (!next.size) return;
    withheldBySession.set(sessionId, next);
    while (withheldBySession.size > MAX_SESSIONS) withheldBySession.delete(withheldBySession.keys().next().value as string);
  }

  const isWithheld = (sessionId: string, toolName: string): boolean => withheldBySession.get(sessionId)?.has(toolName.toLowerCase()) ?? false;

  const base = {
    ...(options.policyName ? { policyName: options.policyName } : {}),
    ...(options.subjectId ? { subjectId: options.subjectId } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
  };

  /** Makes one check and reports its verdict. Undefined when Autessa couldn't answer and `failOpen` covers that. */
  async function inspect(turn: Turn, step: Step): Promise<InspectResponse | undefined> {
    const { sessionId } = turn;
    let verdict: InspectResponse;
    try {
      verdict = await firewall.inspect({ ...base, ...step, sessionId }, options.timeout ? { signal: AbortSignal.timeout(options.timeout) } : {});
    } catch (err) {
      if (options.failOpen && failModeApplies(err)) return undefined;
      throw err;
    }
    await options.onVerdict?.({
      phase: step.phase,
      sessionId,
      verdict,
      ...(step.toolName ? { toolName: step.toolName } : {}),
      ...(step.phase === 'TOOL_DEFINITIONS' ? { blockedTools: [...withheldToolNames(verdict, step.tools ?? [])] } : {}),
    });
    return verdict;
  }

  /**
   * What to do with a step, given its verdict. When the person is asked to verify and passes, the same step is checked
   * again and only the new verdict counts.
   */
  async function settle(turn: Turn, step: Step, verdict: InspectResponse | undefined): Promise<Outcome> {
    if (!verdict) return { decision: GO_AHEAD };
    const { phase, toolName } = step;
    const read = (v: InspectResponse, canVerify: boolean) =>
      decide({ ...v, safeReply: safeReplyOf(v, safeReply) }, { phase, canVerify, canApprove: turn.ownConversation && phase === 'TOOL_CALL' });
    const hook = options.onChallenge;
    let decision = read(verdict, !!hook);
    if (hook && decision.hold?.kind === 'VERIFY') {
      const passed =
        (phase === 'USER_INPUT' || phase === 'TOOL_CALL') &&
        (await passesChallenge(
          firewall,
          hook,
          { phase, sessionId: turn.sessionId, verdict, ...(toolName ? { toolName } : {}) },
          () => (options.timeout ? AbortSignal.timeout(options.timeout) : undefined),
        ));
      // When the second check can't be made, the first verdict stands: passing alone never runs the step.
      if (passed) verdict = (await inspect(turn, step)) ?? verdict;
      decision = read(verdict, false);
    }
    const masked = decision.proceed ? redactedTextOf(verdict) : undefined;
    return { decision, ...(masked !== undefined ? { masked } : {}) };
  }

  /** The fields every check about a tool carries. */
  function toolFields(name: string): Partial<Step> {
    const toolType = options.toolTypes?.[name];
    return {
      toolName: name,
      ...(checksDefinitions ? { toolServer } : {}),
      ...(toolType ? { toolType } : {}),
      ...(options.gatedTools?.includes(name) ? { toolGated: true } : {}),
      ...(options.sensitiveTools?.includes(name) ? { toolDisclosure: { sensitive: true } } : {}),
    };
  }

  async function startTurn(params: LanguageModelV4CallOptions): Promise<Turn> {
    const fromOption = typeof options.sessionId === 'function' ? options.sessionId(params) : options.sessionId;
    const given = fromOption || (params.providerOptions?.['autessa'] as { sessionId?: string } | undefined)?.sessionId;
    if (given) return { sessionId: given, ownConversation: true };
    // The steps of one call share an id, carried on the assistant's message parts. Those can come back from a browser,
    // so only an id made here counts.
    const earlier = missingSession === 'per_call' ? idsInPrompt(params.prompt).find((id) => ownIds.has(id)) : undefined;
    const sessionId =
      earlier ??
      (await sessionWhenMissing(
        missingSession,
        'Pass sessionId: <your conversation id> to autessaFirewall(), or providerOptions: { autessa: { sessionId } } on the call.',
      ));
    ownIds.delete(sessionId);
    ownIds.add(sessionId);
    if (ownIds.size > MAX_SESSIONS) ownIds.delete(ownIds.values().next().value as string);
    return { sessionId, ownConversation: false };
  }

  async function screenTools(params: LanguageModelV4CallOptions, turn: Turn): Promise<LanguageModelV4CallOptions> {
    const fnTools = (params.tools ?? []).filter((t): t is LanguageModelV4FunctionTool => t.type === 'function');
    if (!fnTools.length) return params;
    const defs = fnTools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      inputSchema: t.inputSchema as Record<string, unknown>,
      server: toolServer,
    }));
    scope ??= cacheScope(firewall.client, options.policyName);
    const withheld = await screenDefinitions(definitionCache, await scope, defs, (unseen) =>
      inspect(turn, { phase: 'TOOL_DEFINITIONS', tools: unseen as never }),
    );
    rememberWithheld(turn.sessionId, defs.map((d) => d.name), withheld);
    if (!withheld.size) return params;
    const tools = (params.tools ?? []).filter((t) => !(t.type === 'function' && withheld.has(t.name)));
    const choice = params.toolChoice;
    const next: LanguageModelV4CallOptions = { ...params, tools };
    if (choice && choice.type === 'tool' && withheld.has(choice.toolName)) next.toolChoice = { type: 'auto' };
    return next;
  }

  /** Everything checked before the model: the tool definitions, then the user's message or the tool results. */
  async function precheck(params: LanguageModelV4CallOptions): Promise<{ params: LanguageModelV4CallOptions; turn: Turn }> {
    const turn = await startTurn(params);
    let next = checksDefinitions ? await screenTools(params, turn) : params;
    // Read once per call (only when needed) and written back once, so parallel tool results don't overwrite each other.
    let loaded: Promise<SessionRewrites> | undefined;
    const rewrites = () => (loaded ??= loadRewrites(turn.sessionId));
    let dirty = false;
    next = await scrubHistory(next, rewrites);

    const last = next.prompt[next.prompt.length - 1];
    if (last?.role === 'user' && checks.userInput) {
      const text = textOf(last.content);
      if (text.trim()) {
        const step: Step = { phase: 'USER_INPUT', text };
        const { decision, masked } = await settle(turn, step, await inspect(turn, step));
        const key = await sha256Hex(text);
        const { user } = await rewrites();
        if (!decision.proceed) {
          turn.shortCircuit = decision.reply ?? safeReply;
          dirty = remember(user, key, { text: decision.tombstone ?? REMOVED_PLACEHOLDER, stopped: true });
        } else if (masked !== undefined) {
          dirty = remember(user, key, { text: masked });
          next = { ...next, prompt: [...next.prompt.slice(0, -1), { ...last, content: withUserText(last.content, { text: masked }) }] };
        } else {
          dirty = user.delete(key); // goes through as it is (for example after the person verified)
        }
      }
    } else if (last?.role === 'tool' && checks.toolResults) {
      const content = await Promise.all(
        last.content.map(async (part) => {
          if (part.type !== 'tool-result') return part;
          const out = part.output;
          const result = out.type === 'text' || out.type === 'json' || out.type === 'error-text' || out.type === 'error-json' ? out.value : out;
          const step: Step = { phase: 'TOOL_RESULT', ...toolFields(part.toolName), result: result as never };
          const { decision, masked } = await settle(turn, step, await inspect(turn, step));
          const value = decision.proceed ? masked : (decision.toolResult ?? FIREWALL_ACTION_TEXTS['resultRemoved']!);
          if (value === undefined) return part;
          const output: LanguageModelV4ToolResultOutput = { type: 'text', value };
          dirty = remember((await rewrites()).tool, part.toolCallId, output);
          return { ...part, output };
        }),
      );
      if (dirty) next = { ...next, prompt: [...next.prompt.slice(0, -1), { ...last, content }] };
    }
    if (dirty) await saveRewrites(turn.sessionId, await rewrites());
    return { params: { ...next, prompt: withStoppedBeside(next.prompt, turn) }, turn };
  }

  /** Puts calls stopped beside allowed ones back into the prompt, each with the result meant for the model. */
  function withStoppedBeside(prompt: LanguageModelV4Prompt, turn: Turn): LanguageModelV4Prompt {
    if (!stoppedBeside.size) return prompt;
    const out = [...prompt];
    for (let i = 0; i < out.length - 1; i++) {
      const asked = out[i]!;
      const answered = out[i + 1]!;
      if (asked.role !== 'assistant' || answered.role !== 'tool') continue;
      const held = new Set(asked.content.flatMap((p) => (p.type === 'tool-call' ? (stoppedBeside.get(besideKey(turn, p.toolCallId)) ?? []) : [])));
      if (!held.size) continue;
      const [calls, results] = asMessages([...held].map((h) => h.call), [...held]);
      out[i] = { ...asked, content: [...asked.content, ...calls.content] };
      out[i + 1] = { ...answered, content: [...answered.content, ...results.content] };
    }
    return out;
  }

  function rememberStoppedBeside(turn: Turn, kept: ReadonlyArray<LanguageModelV4Content>, stopped: StoppedCall[]): void {
    for (const c of kept) if (isRunnable(c)) stoppedBeside.set(besideKey(turn, c.toolCallId), stopped);
    while (stoppedBeside.size > MAX_SESSIONS) stoppedBeside.delete(stoppedBeside.keys().next().value as string);
  }

  /**
   * The prompt with earlier user messages and tool results that were stopped or masked swapped for what the model may
   * see. A stopped message is found by what `store` remembers for the session, and by the safe reply after it (marked
   * in its metadata, which the AI SDK copies into `response.messages`).
   */
  async function scrubHistory(params: LanguageModelV4CallOptions, rewrites: () => Promise<SessionRewrites>): Promise<LanguageModelV4CallOptions> {
    const { prompt } = params;
    if (!prompt.slice(0, -1).some((m) => m.role === 'user' || m.role === 'tool')) return params;
    const { user, tool } = await rewrites();
    const out: LanguageModelV4Prompt = [];
    for (const [i, message] of prompt.entries()) {
      if (i < prompt.length - 1 && message.role === 'user') {
        const known = user.get(await sha256Hex(textOf(message.content)));
        const instead = isStoppedReply(prompt[i + 1]) && !known?.stopped ? { text: REMOVED_PLACEHOLDER, stopped: true } : known;
        out.push(instead ? { ...message, content: withUserText(message.content, instead) } : message);
      } else if (i < prompt.length - 1 && message.role === 'tool') {
        const content = message.content.map((part) => {
          const output = part.type === 'tool-result' ? tool.get(part.toolCallId) : undefined;
          return output ? ({ ...part, output } as typeof part) : part;
        });
        out.push({ ...message, content });
      } else out.push(message);
    }
    return { ...params, prompt: out };
  }

  function toolCallStep(c: ToolCallContent): Step {
    const args = parseJson(c.input);
    return {
      phase: 'TOOL_CALL',
      ...toolFields(c.toolName),
      args: (typeof args === 'object' && args !== null ? args : { input: args }) as Record<string, unknown>,
    };
  }

  /** A call to a tool withheld from the model in this session gets its verdict here, without asking the server. */
  async function inspectCall(turn: Turn, step: Step): Promise<InspectResponse | undefined> {
    const toolName = step.toolName!;
    if (!isWithheld(turn.sessionId, toolName)) return checks.toolCalls ? inspect(turn, step) : undefined;
    await options.onVerdict?.({ phase: 'TOOL_CALL', sessionId: turn.sessionId, verdict: structuredClone(TOOL_WITHHELD_VERDICT), toolName });
    return TOOL_WITHHELD_VERDICT;
  }

  /** Makes every check on the model's answer, at once. */
  async function inspectAnswer(turn: Turn, content: LanguageModelV4Content[]) {
    const calls = content.filter(isRunnable).map((call) => ({ call, step: toolCallStep(call) }));
    const text = textOf(content);
    const reply: Step = { phase: 'FINAL_RESPONSE', text };
    const [callVerdicts, replyVerdict] = await Promise.all([
      Promise.all(calls.map(async (c) => ({ ...c, verdict: await inspectCall(turn, c.step) }))),
      checks.finalResponse && text.trim() ? inspect(turn, reply) : undefined,
    ]);
    return { calls: callVerdicts, reply, replyVerdict };
  }

  async function postcheck(turn: Turn, content: LanguageModelV4Content[]): Promise<Screened> {
    const { calls, reply, replyVerdict } = await inspectAnswer(turn, content);
    const stopped: StoppedCall[] = [];
    // One at a time, so the app shows one input when the person must verify.
    for (const { call, step, verdict } of calls) {
      const { decision } = await settle(turn, step, verdict);
      if (!decision.proceed) stopped.push({ call, result: decision.toolResult ?? FIREWALL_ACTION_TEXTS['toolBlocked']! });
    }
    const { decision, masked } = await settle(turn, reply, replyVerdict);
    const text = decision.proceed ? masked : (decision.reply ?? safeReply);
    return { stopped, replyStopped: !decision.proceed, ...(text !== undefined ? { text } : {}) };
  }

  return {
    specificationVersion: 'v4',

    async transformParams({ params }) {
      const { params: next, turn } = await precheck(params);
      turns.set(next, turn);
      return next;
    },

    async wrapGenerate({ doGenerate, params, model }) {
      const known = turns.get(params);
      const { params: next, turn } = known ? { params, turn: known } : await precheck(params);
      if (turn.shortCircuit !== undefined) return syntheticResult(turn.shortCircuit, turn);

      const first = known ? await doGenerate() : await model.doGenerate(next);
      const result = await screenGenerate(first, next, model, turn);
      return { ...result, content: result.content.map((c) => tag(c, turn)) };
    },

    async wrapStream({ doStream, params, model }) {
      const known = turns.get(params);
      const { params: next, turn } = known ? { params, turn: known } : await precheck(params);
      if (turn.shortCircuit !== undefined) return syntheticStream(turn.shortCircuit, turn);

      const upstream = known ? await doStream() : await model.doStream(next);
      if (options.streamMode === 'audit-only') return { ...upstream, stream: upstream.stream.pipeThrough(auditTransform(turn)) };

      // Buffer mode: read everything, check it, then replay (replacing what was stopped).
      const parts = await screenStream(await readAll(upstream.stream), next, model, turn);
      return { ...upstream, stream: arrayStream(parts.map((p) => tag(p, turn))) };
    },
  };

  /**
   * One generate step, checked: stopped tool calls don't run and a stopped or masked reply is replaced. When no other
   * call is left to run, the model is asked again right away with the stopped calls' results, and its answer is this
   * step's answer. Otherwise the next step's prompt carries them.
   */
  async function screenGenerate(
    result: LanguageModelV4GenerateResult,
    params: LanguageModelV4CallOptions,
    model: LanguageModelV4,
    turn: Turn,
    round = 0,
  ): Promise<LanguageModelV4GenerateResult> {
    const screened = await postcheck(turn, result.content);
    const { stopped, text, replyStopped } = screened;
    if (!stopped.length && text === undefined) return result;

    const stoppedIds = new Set(stopped.map((s) => s.call.toolCallId));
    const askAgain = needsAnotherAnswer(screened, result.content, round);
    const content: LanguageModelV4Content[] = [];
    let placed = false;
    for (const c of result.content) {
      if (c.type === 'tool-call' && stoppedIds.has(c.toolCallId)) continue;
      if (c.type === 'text' && text !== undefined && !placed) {
        content.push({ type: 'text', text });
        placed = true;
      } else if (!isReplaced(c.type, screened, askAgain)) content.push(c);
    }
    if (askAgain) {
      const next = withResults(params, result.content, screened);
      const inner = await screenGenerate(await model.doGenerate(next), next, model, turn, round + 1);
      return { ...inner, content: [...content, ...inner.content], usage: addUsage(result.usage, inner.usage) };
    }
    const runs = content.some(isRunnable);
    if (runs) rememberStoppedBeside(turn, content, stopped);
    else if (!textOf(content).trim()) content.push({ type: 'text', text: safeReply });
    const out: LanguageModelV4GenerateResult = { ...result, content, finishReason: finishReasonOf(result.finishReason, runs, replyStopped) };
    if (text !== undefined && result.response) {
      const { body: _original, ...response } = result.response; // the provider's own copy of the reply
      out.response = response;
    }
    return out;
  }

  /** The stream version of {@link screenGenerate}: the parts to replay. */
  async function screenStream(
    parts: LanguageModelV4StreamPart[],
    params: LanguageModelV4CallOptions,
    model: LanguageModelV4,
    turn: Turn,
    round = 0,
  ): Promise<LanguageModelV4StreamPart[]> {
    const content = collectContent(parts);
    const screened = await postcheck(turn, content);
    const { stopped, text, replyStopped } = screened;
    if (!stopped.length && text === undefined) return parts;

    const stoppedIds = new Set(stopped.map((s) => s.call.toolCallId));
    const askAgain = needsAnotherAnswer(screened, content, round);
    const runs = content.some((c) => isRunnable(c) && !stoppedIds.has(c.toolCallId));
    const out: LanguageModelV4StreamPart[] = [];
    let placed = false;
    for (const p of parts) {
      if ((p.type === 'tool-input-start' || p.type === 'tool-input-delta' || p.type === 'tool-input-end') && stoppedIds.has(p.id)) continue;
      if (p.type === 'tool-call' && stoppedIds.has(p.toolCallId)) continue;
      if (text !== undefined && !placed && p.type.startsWith('text-')) {
        out.push(...textParts(replyStopped ? 'autessa-safe-reply' : 'autessa-masked-reply', text));
        placed = true;
      } else if (p.type === 'finish') {
        if (!askAgain && !runs && !textOf(content).trim()) out.push(...textParts('autessa-safe-reply', safeReply));
        out.push({ ...p, finishReason: finishReasonOf(p.finishReason, runs, replyStopped) });
      } else if (!isReplaced(p.type, screened, askAgain)) out.push(p);
    }
    if (!askAgain) {
      if (runs) rememberStoppedBeside(turn, content.filter((c) => isRunnable(c) && !stoppedIds.has(c.toolCallId)), stopped);
      return out;
    }
    const next = withResults(params, content, screened);
    const again = await model.doStream(next);
    const inner = await screenStream(await readAll(again.stream), next, model, turn, round + 1);
    const finished = out.find((p) => p.type === 'finish');
    const tail = inner
      .filter((p) => p.type !== 'stream-start')
      .map((p): LanguageModelV4StreamPart => {
        if (p.type === 'finish') return finished ? { ...p, usage: addUsage(finished.usage, p.usage) } : p;
        // Text and reasoning ids are only unique within one answer, so keep the second answer's apart.
        return /^(text|reasoning)-/.test(p.type) ? ({ ...p, id: `autessa-${(p as { id: string }).id}` } as LanguageModelV4StreamPart) : p;
      });
    return [...out.filter((p) => p.type !== 'finish'), ...tail];
  }

  /** Records what the policy says about an answer that is already shown. */
  function auditTransform(turn: Turn): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
    const seen: LanguageModelV4StreamPart[] = [];
    return new TransformStream({
      transform(part, controller) {
        seen.push(part);
        controller.enqueue(tag(part, turn));
      },
      async flush(controller) {
        try {
          await inspectAnswer(turn, collectContent(seen));
        } catch (err) {
          // The reply has already been shown: report that the check could not be made instead of passing silently.
          controller.enqueue({ type: 'error', error: err });
        }
      },
    });
  }
}

/** True when the model should hear what happened to its calls: all were stopped, and the reply wasn't. */
function needsAnotherAnswer({ stopped, replyStopped }: Screened, content: ReadonlyArray<LanguageModelV4Content>, round: number): boolean {
  return stopped.length > 0 && !replyStopped && round < MAX_ROUNDS && content.filter(isRunnable).length === stopped.length;
}

/**
 * Whether a part of the model's answer is left out because the text it belongs to was replaced: the text itself, its
 * reasoning and sources, and the provider's raw copy. Reasoning also goes when the model is asked again, because a
 * provider can refuse reasoning without the calls it led to.
 */
function isReplaced(type: string, { text, replyStopped }: Screened, askAgain: boolean): boolean {
  if (askAgain && type.startsWith('reasoning')) return true;
  if (text === undefined) return false;
  return /^(text|reasoning|source|custom|raw)/.test(type) || (replyStopped && type === 'file');
}

/** `runs`: a tool call is left to run. */
function finishReasonOf(original: LanguageModelV4FinishReason, runs: boolean, replyStopped: boolean): LanguageModelV4FinishReason {
  if (replyStopped) return FILTERED;
  return original.unified === 'tool-calls' && !runs ? { unified: 'stop', raw: 'autessa-firewall' } : original;
}

type AssistantMessage = Extract<LanguageModelV4Message, { role: 'assistant' }>;
type ToolMessage = Extract<LanguageModelV4Message, { role: 'tool' }>;

/** The model's own parts, and the results of its stopped calls, as the two messages of a tool step. */
function asMessages(parts: ReadonlyArray<LanguageModelV4Content>, stopped: ReadonlyArray<StoppedCall>): [AssistantMessage, ToolMessage] {
  const asked: AssistantMessage['content'] = [];
  for (const c of parts) {
    const meta = 'providerMetadata' in c && c.providerMetadata ? { providerOptions: c.providerMetadata } : {};
    if (c.type === 'reasoning' || (c.type === 'text' && c.text.trim())) asked.push({ type: c.type, text: c.text, ...meta });
    else if (isRunnable(c)) asked.push({ type: 'tool-call', toolCallId: c.toolCallId, toolName: c.toolName, input: parseJson(c.input), ...meta });
  }
  const results: ToolMessage['content'] = stopped.map(({ call, result }) => ({
    type: 'tool-result',
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    output: { type: 'text', value: result },
  }));
  return [
    { role: 'assistant', content: asked },
    { role: 'tool', content: results },
  ];
}

/** `params` for asking the model again after all its calls were stopped. It may answer in text even if a call was forced. */
function withResults(params: LanguageModelV4CallOptions, content: ReadonlyArray<LanguageModelV4Content>, { stopped, text }: Screened): LanguageModelV4CallOptions {
  const parts = text === undefined ? content : content.filter((c) => c.type !== 'text'); // masked: leave the original out
  const forced = params.toolChoice?.type === 'required' || params.toolChoice?.type === 'tool';
  return { ...params, prompt: [...params.prompt, ...asMessages(parts, stopped)], ...(forced ? { toolChoice: { type: 'auto' } } : {}) };
}

const sum = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));

/** Token usage of two model calls together. */
function addUsage(a: LanguageModelV4Usage, b: LanguageModelV4Usage): LanguageModelV4Usage {
  return {
    inputTokens: {
      total: sum(a.inputTokens.total, b.inputTokens.total),
      noCache: sum(a.inputTokens.noCache, b.inputTokens.noCache),
      cacheRead: sum(a.inputTokens.cacheRead, b.inputTokens.cacheRead),
      cacheWrite: sum(a.inputTokens.cacheWrite, b.inputTokens.cacheWrite),
    },
    outputTokens: {
      total: sum(a.outputTokens.total, b.outputTokens.total),
      text: sum(a.outputTokens.text, b.outputTokens.text),
      reasoning: sum(a.outputTokens.reasoning, b.outputTokens.reasoning),
    },
  };
}

async function readAll<T>(stream: ReadableStream<T>): Promise<T[]> {
  const out: T[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out.push(value);
  }
}

/** Rebuilds generate-style content (text, reasoning and tool calls) from stream parts. */
export function collectContent(parts: ReadonlyArray<LanguageModelV4StreamPart>): LanguageModelV4Content[] {
  const out: LanguageModelV4Content[] = [];
  type Block = Extract<LanguageModelV4Content, { type: 'text' | 'reasoning' }>;
  const blocks = new Map<string, Block>();
  for (const p of parts) {
    switch (p.type) {
      case 'tool-call':
        out.push(p);
        break;
      case 'text-start':
      case 'text-delta':
      case 'text-end':
      case 'reasoning-start':
      case 'reasoning-delta':
      case 'reasoning-end': {
        const type = p.type.startsWith('text') ? 'text' : 'reasoning';
        const key = `${type}:${p.id}`;
        const open = p.type.endsWith('-start') ? undefined : blocks.get(key);
        const block: Block = open ?? { type, text: '' };
        if (!open) {
          blocks.set(key, block);
          out.push(block);
        }
        if ('delta' in p) block.text += p.delta;
        if (p.providerMetadata) block.providerMetadata = p.providerMetadata;
      }
    }
  }
  return out;
}

function textParts(id: string, text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id },
    { type: 'text-delta', id, delta: text },
    { type: 'text-end', id },
  ];
}

function arrayStream<T>(items: T[]): ReadableStream<T> {
  return new ReadableStream<T>({
    start(controller) {
      for (const i of items) controller.enqueue(i);
      controller.close();
    },
  });
}

function syntheticResult(text: string, turn: Turn): LanguageModelV4GenerateResult {
  return { content: [markStopped(tag({ type: 'text', text }, turn))], finishReason: FILTERED, usage: ZERO_USAGE, warnings: [] };
}

function syntheticStream(text: string, turn: Turn): LanguageModelV4StreamResult {
  const parts: LanguageModelV4StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    ...textParts('autessa-safe-reply', text),
    { type: 'finish', usage: ZERO_USAGE, finishReason: FILTERED },
  ];
  return { stream: arrayStream(parts.map((p) => markStopped(tag(p, turn)))) };
}

/** Adds to a part's `providerMetadata.autessa`. Providers ignore that namespace. */
function annotate<T extends { type: string }>(part: T, fields: Record<string, unknown>): T {
  const meta = (part as { providerMetadata?: Record<string, Record<string, unknown>> }).providerMetadata ?? {};
  return { ...part, providerMetadata: { ...meta, autessa: { ...(meta['autessa'] ?? {}), ...fields } } };
}

/**
 * Marks the safe reply given instead of a stopped user message (`providerMetadata.autessa.inputStopped`). The AI SDK
 * copies it into `response.messages`, so on a later call the message just before that reply is known to be the
 * stopped one, even in another process.
 */
function markStopped<T extends { type: string }>(part: T): T {
  return /^text(-start|-end)?$/.test(part.type) ? annotate(part, { inputStopped: true }) : part;
}

/** True for an assistant message that is the safe reply to a stopped user message. */
function isStoppedReply(message: LanguageModelV4Prompt[number] | undefined): boolean {
  if (message?.role !== 'assistant') return false;
  return message.content.some((part) => (part.providerOptions?.['autessa'] as { inputStopped?: unknown } | undefined)?.inputStopped === true);
}

type UserContent = Extract<LanguageModelV4Prompt[number], { role: 'user' }>['content'];

/** User content with its text replaced. Files are kept unless the message was stopped. */
function withUserText(content: UserContent, { text, stopped }: UserRewrite): UserContent {
  if (stopped) return [{ type: 'text', text }];
  const out: UserContent = [];
  let placed = false;
  for (const part of content) {
    if (part.type === 'text') {
      if (!placed) out.push({ ...part, text });
      placed = true;
      continue;
    }
    out.push(part);
  }
  return out;
}

/** Adds one entry to a session's list, forgetting its oldest past the per-session cap. Returns true (changed). */
function remember<V>(map: Map<string, V>, key: string, value: V): true {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REMEMBERED_PER_SESSION) map.delete(map.keys().next().value as string);
  return true;
}

/** The ids {@link tag} put on the assistant's earlier messages, newest first. Anyone who sends the history can set them. */
function idsInPrompt(prompt: LanguageModelV4Prompt): string[] {
  return prompt
    .flatMap((m) => (m.role === 'assistant' ? m.content : []))
    .map((part) => (part.providerOptions?.['autessa'] as { sessionId?: unknown } | undefined)?.sessionId)
    .filter((id): id is string => typeof id === 'string')
    .reverse();
}

const TAGGED = new Set(['text', 'reasoning', 'tool-call', 'text-start', 'text-end', 'reasoning-start', 'reasoning-end']);

/**
 * Without a conversation id, puts the id made for this call on the assistant's message parts. The AI SDK copies part
 * metadata into the next step's prompt, so the steps of one call share it.
 */
function tag<T extends { type: string }>(part: T, turn: Turn): T {
  return turn.ownConversation || !TAGGED.has(part.type) ? part : annotate(part, { sessionId: turn.sessionId });
}
