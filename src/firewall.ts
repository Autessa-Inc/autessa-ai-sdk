import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4FinishReason,
  LanguageModelV4FunctionTool,
  LanguageModelV4GenerateResult,
  LanguageModelV4Middleware,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4ToolCallPart,
  LanguageModelV4ToolResultPart,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';
import { type AutessaClient, type AutessaClientOptions, randomUUID, sha256Hex } from '@autessa/core';
import {
  Firewall,
  safeReplyOf,
  stops,
  withheldToolNames,
  type FirewallProfile,
  type InspectRequest,
  type InspectResponse,
  type Phase,
} from '@autessa/firewall';
import { cacheScope, screenDefinitions, sharedToolDefinitionCache, type ToolDefinitionCache } from './verdict';
import { completeChallenge, type ChallengeOutcome, type OnChallenge } from './challenge';
import { followsFailOpen } from './failure';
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

/**
 * How a streamed reply is checked. `passthrough` is the deprecated name for `audit-only` (see
 * `AutessaFirewallOptions.streamMode`).
 */
export type StreamMode = 'buffer' | 'audit-only' | 'passthrough';

let warnedPassthrough = false;

/** `audit-only` for either name, warning once per process for the old one. */
function resolveStreamMode(mode: StreamMode | undefined): 'buffer' | 'audit-only' {
  if (mode !== 'passthrough') return mode === 'audit-only' ? 'audit-only' : 'buffer';
  if (!warnedPassthrough) {
    warnedPassthrough = true;
    const message =
      "autessaFirewall: streamMode 'passthrough' is deprecated; use 'audit-only' (same behaviour). " +
      'It only audits: blocked replies are shown and blocked tool calls run.';
    const proc = (globalThis as { process?: { emitWarning?: (m: string, o: { type: string; code: string }) => void } }).process;
    if (typeof proc?.emitWarning === 'function') proc.emitWarning(message, { type: 'DeprecationWarning', code: 'AUTESSA_STREAM_PASSTHROUGH' });
    else console.warn(message);
  }
  return 'audit-only';
}

/** For tests: lets the deprecation warning show again. */
export function resetDeprecationWarnings(): void {
  warnedPassthrough = false;
}

export interface AutessaFirewallOptions {
  /** An Autessa client, or client options. Defaults to env `AUTESSA_API_KEY`. */
  client?: AutessaClient | AutessaClientOptions;
  /** Shortcut for `client: { apiKey }`. */
  apiKey?: string;
  /** Use an existing Firewall instead of building one. */
  firewall?: Firewall;
  /**
   * Conversation id for the firewall. Default: `providerOptions.autessa.sessionId` on the call; otherwise the
   * id this middleware recorded on an earlier assistant message in the prompt (so every step of a multi-step
   * `generateText`/`streamText` call, and later turns that send the same messages back, share one id);
   * otherwise a new random id. Pass one per conversation so checks that span turns work.
   */
  sessionId?: string | ((params: LanguageModelV4CallOptions) => string | undefined);
  /** Firewall policy to apply. Default: your company's default policy. */
  policyName?: string;
  /** The end user (caller, member) the conversation is about. */
  subjectId?: string;
  /** Which detection layers run: `fast`, `balanced` or `thorough`. Preview. */
  profile?: FirewallProfile;
  /** What the user sees when something is blocked and the policy sends no reply of its own. */
  safeReply?: string;
  /**
   * Streaming: `buffer` (default) holds the reply until it is checked, so a blocked reply is never shown and a
   * blocked tool call never runs.
   *
   * `audit-only` streams immediately and checks only at the end, to record what the policy says. Nothing is
   * stopped or replaced: a blocked reply has already been shown, and **blocked tool calls run**. Use it only where
   * that is acceptable. In audit-only mode, a check that can't run ends the stream with an `error` part unless
   * `failOpen` is set (a setup problem, such as a missing or rejected key, ends it with an `error` part either way). (The user's message, tool results and tool definitions are still checked and enforced
   * before the model, as in `buffer`.)
   *
   * `passthrough` is the old name for `audit-only`. It still works and warns once; it will be removed in a future
   * major version.
   */
  streamMode?: StreamMode;
  /** Check tool definitions (preview `TOOL_DEFINITIONS` phase) and withhold blocked tools. Default true. */
  inspectToolDefinitions?: boolean;
  /** The name recorded as the tools' source. Default `ai-sdk`. */
  toolServer?: string;
  /**
   * Where tool-definition verdicts are remembered. Default: the cache shared with `autessaTools()`, so a
   * definition is checked once per API key and policy.
   */
  toolDefinitionCache?: ToolDefinitionCache;
  /** Turn individual checks off. All are on by default. */
  checks?: { userInput?: boolean; toolResults?: boolean; toolCalls?: boolean; finalResponse?: boolean };
  /** Called with every verdict, including DURESS (which is never shown to the user). */
  onVerdict?: (event: VerdictEvent) => void | Promise<void>;
  /**
   * When Autessa can't answer a check (it is unreachable, times out, fails with a server error, or sends an answer
   * that can't be read): `false` (default) fails the call, so nothing goes through unchecked; `true` continues
   * without that check.
   *
   * A setup problem always fails the call, even with `true`: no API key, a key Autessa rejects, a key without the
   * firewall permission, an account out of credit, or a request Autessa refuses. The error (`AuthError`,
   * `PermissionError`, `BudgetError`, `ValidationError`) carries a hint that says what to fix.
   */
  failOpen?: boolean;
  /**
   * Longest a single check may take, in milliseconds, retries included. Default: the client's own timeout
   * (30 s per attempt). A check that runs out of time counts as a failure (see `failOpen`).
   */
  timeout?: number;
  /**
   * Lets the person answer an "Ask to verify" (CHALLENGE) on the user's message or on a tool call without the
   * answer passing through the model. Show your own masked input and return what was typed (or `null` to cancel).
   * The answer is sent to Autessa's verify endpoint only; it is never added to the prompt or reported to
   * `onVerdict`. On a pass the request that was waiting runs (the model call, or the tool call). A wrong answer,
   * a cancel, or a lock stops it as without a hook. Without this hook the person sees the challenge prompt and
   * the turn stops, as before. The duress word looks like a pass, but the request that was waiting doesn't run: the
   * tool's result (or, on the user's message, the reply) is {@link NOT_AVAILABLE}, and for the rest of the session
   * that tool, and anything else the firewall asks to verify, gets the same answer without asking again.
   */
  onChallenge?: OnChallenge;
  /**
   * Where the middleware remembers things per session between calls: which earlier user messages and tool results
   * were stopped or masked, so they stay replaced on later calls; and a duress answer given at a challenge, for the
   * rest of the session. One store holds both, under separate keys. Default: in memory, in this middleware instance
   * (at most 1,000 sessions, the least recently used forgotten first). Pass a shared store to keep it across server
   * instances, restarts and a middleware built per request. The duress memory is best effort either way: the backend
   * switch `AAF_DURESS_REFUSES_ALL_CHALLENGES` is what makes the firewall itself refuse every later challenge in the
   * session.
   */
  store?: SessionStore;
}

export const DEFAULT_SAFE_REPLY = "Sorry, I can't help with that request.";

/**
 * What the model gets as the tool's result when a tool call is stopped for `DURESS`: the same answer an Autessa agent
 * gives. No code and no reason, so nothing reveals the duress.
 */
export const NOT_AVAILABLE = "That isn't available right now.";

/**
 * An enforced `DURESS`: the person used their duress word. At a tool call the tool doesn't run, and at a tool result
 * the result is withheld; either way the model is told only {@link NOT_AVAILABLE}. Checked here rather than through
 * `stops()`, so it holds whichever `@autessa/firewall` is installed.
 */
export function isEnforcedDuress(verdict: Pick<InspectResponse, 'action' | 'enforced'> | null | undefined): boolean {
  return !!verdict && verdict.enforced !== false && verdict.action === 'DURESS';
}

/**
 * `stops()` with the phase passed explicitly. A newer `@autessa/firewall` uses the phase to decide DURESS (it stops at
 * TOOL_CALL and TOOL_RESULT); the vendored one takes only the verdict and ignores it. DURESS is handled here before
 * this is called, so both give the same answer.
 */
const stopsAt = stops as (verdict: Pick<InspectResponse, 'action' | 'enforced'> | null | undefined, phase: Phase) => boolean;

/** How many times in one step the model is asked again after being told a tool under duress isn't available. */
const MAX_DURESS_ROUNDS = 3;

/** How many guarded tools are remembered for one session (the oldest is forgotten first). */
const MAX_GUARDED_TOOLS = 100;

/** How a reply that stands in for the model's (a duress answer on the user's message) ends: like any other reply. */
const STOPPED: LanguageModelV4FinishReason = { unified: 'stop', raw: 'autessa-firewall' };

type ToolCallContent = Extract<LanguageModelV4Content, { type: 'tool-call' }>;

/**
 * What a stopped user message becomes in the prompt on later calls, so the model never reads it. The same text the
 * LiveKit adapter uses.
 */
export const REMOVED_PLACEHOLDER = '[message removed by the firewall]';

const WITHHELD = 'This tool result was withheld by the Autessa firewall.';

/**
 * The firewall's masked text (`redactedText`), to use in place of the original. Undefined when there is none, and in
 * monitor mode (`enforced: false`), where nothing is changed.
 */
export function redactedTextOf(verdict: Pick<InspectResponse, 'enforced' | 'redactedText'> | null | undefined): string | undefined {
  if (!verdict || verdict.enforced === false) return undefined;
  const text = verdict.redactedText;
  return typeof text === 'string' && text.trim() ? text : undefined;
}

/**
 * How many sessions are remembered: by the default store, and for withheld tools (the least recently used, or
 * oldest, is forgotten first).
 */
const MAX_SESSIONS = 1000;

/**
 * How many replaced user messages, and how many replaced tool results, one session remembers (the oldest is forgotten
 * first). Per session, so traffic in other conversations never pushes a session's entries out.
 */
const MAX_REMEMBERED_PER_SESSION = 500;

/**
 * What one session remembers: what to send the model instead of a user message that was stopped (REMOVED_PLACEHOLDER)
 * or masked (the redacted text), keyed by a hash of the message's text; and the same for tool results that were
 * withheld or masked, keyed by tool call id.
 */
interface SessionRewrites {
  user: Map<string, string>;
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

interface CallState {
  sessionId: string;
  /** Set when the user input was blocked: the model is not called. */
  shortCircuit?: string;
  /** How the short-circuit reply ends. Default: content filter. */
  finishReason?: LanguageModelV4FinishReason;
}

function textOf(parts: ReadonlyArray<{ type: string; text?: string }>): string {
  return parts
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

/**
 * Autessa AI Application Firewall as AI SDK middleware. Works with any model provider.
 *
 *   const model = wrapLanguageModel({ model: anthropic('claude-sonnet-4-5'), middleware: autessaFirewall() });
 */
export function autessaFirewall(options: AutessaFirewallOptions = {}): LanguageModelV4Middleware {
  const firewall =
    options.firewall ?? new Firewall(options.client ?? (options.apiKey ? { apiKey: options.apiKey } : undefined));
  const safeReply = options.safeReply ?? DEFAULT_SAFE_REPLY;
  const checks = { userInput: true, toolResults: true, toolCalls: true, finalResponse: true, ...(options.checks ?? {}) };
  const toolServer = options.toolServer ?? 'ai-sdk';
  const streamMode = resolveStreamMode(options.streamMode);
  const states = new WeakMap<object, CallState>();
  const definitionCache = options.toolDefinitionCache ?? sharedToolDefinitionCache;
  let scope: Promise<string> | undefined;
  /**
   * Tool calls stopped for DURESS in a step that also had calls allowed to run, keyed by session and each allowed
   * call's id (ids alone can repeat across conversations). The next step's prompt (which carries the allowed calls'
   * results) gets them back, answered with NOT_AVAILABLE.
   */
  const pendingDuress = new Map<string, ToolCallContent[]>();
  const pendingKey = (sessionId: string, toolCallId: string) => `${sessionId}\u0000${toolCallId}`;
  /**
   * Sessions where the person gave their duress word at a challenge, with the tools those challenges guarded, under
   * `autessa:duress:<sessionId>` as `{"tools":[...]}`. As in an Autessa agent, the rest of the session never asks
   * again: anything the firewall asks to verify, and the guarded tools even when the firewall now allows them, get
   * NOT_AVAILABLE.
   */
  const duressKey = (sessionId: string) => `autessa:duress:${sessionId}`;

  /**
   * The one store for everything this middleware remembers per session: the duress memory above, and each session's
   * {@link SessionRewrites} under `autessa:rewrites:<sessionId>`. Your app keeps its own history, so the stopped or
   * unmasked text comes back on every later call; this is how it is swapped out. The default holds two keys per
   * session, so it still remembers MAX_SESSIONS sessions.
   */
  const store: SessionStore = options.store ?? new MemorySessionStore(2 * MAX_SESSIONS);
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

  async function check(req: InspectRequest, extra: Partial<VerdictEvent> = {}): Promise<InspectResponse | undefined> {
    let verdict: InspectResponse;
    try {
      verdict = await firewall.inspect({ ...base, ...req }, options.timeout ? { signal: AbortSignal.timeout(options.timeout) } : {});
    } catch (err) {
      // failOpen covers an Autessa that can't answer, never a setup problem such as a missing or rejected key.
      if (options.failOpen && followsFailOpen(err)) return undefined;
      throw err;
    }
    if (req.phase === 'TOOL_DEFINITIONS') extra = { ...extra, blockedTools: [...withheldToolNames(verdict, req.tools ?? [])] };
    await options.onVerdict?.({ phase: req.phase, sessionId: req.sessionId, verdict, ...extra });
    return verdict;
  }

  function replyFor(verdict: InspectResponse): string {
    if (verdict.action === 'CHALLENGE' && verdict.challenge?.prompt) return verdict.challenge.prompt;
    return safeReplyOf(verdict, safeReply);
  }

  /**
   * For an enforced CHALLENGE: `passed` when it was answered and verified through `onChallenge`, so the request may
   * run; `duress` for the duress word, or for any challenge later in a session that had one (not asked again), so the
   * request doesn't run and is answered NOT_AVAILABLE; else `failed`.
   */
  async function passChallenge(
    verdict: InspectResponse,
    event: { phase: 'USER_INPUT' | 'TOOL_CALL'; sessionId: string; toolName?: string },
  ): Promise<ChallengeOutcome> {
    const enforcedChallenge = verdict.action === 'CHALLENGE' && verdict.enforced !== false;
    const outcome =
      enforcedChallenge && (await duressTools(event.sessionId)) !== undefined
        ? 'duress'
        : await completeChallenge(firewall, options.onChallenge, { ...event, verdict }, {
            ...(options.timeout ? { timeout: options.timeout } : {}),
            ...(options.failOpen ? { failOpen: true } : {}),
          });
    if (outcome === 'duress') await rememberDuressSession(event.sessionId, event.toolName);
    return outcome;
  }

  /** The tools guarded by a duress answer in this session, or `undefined` when the session had none. */
  async function duressTools(sessionId: string): Promise<string[] | undefined> {
    const raw = await store.get(duressKey(sessionId));
    if (raw === undefined || raw === null) return undefined;
    try {
      const tools = (JSON.parse(raw) as { tools?: unknown }).tools;
      return Array.isArray(tools) ? tools.filter((t): t is string => typeof t === 'string') : [];
    } catch {
      return []; // unreadable: still a session with a duress answer
    }
  }

  async function rememberDuressSession(sessionId: string, toolName?: string): Promise<void> {
    const tools = (await duressTools(sessionId)) ?? [];
    if (toolName && !tools.includes(toolName)) tools.push(toolName);
    await store.set(duressKey(sessionId), JSON.stringify({ tools: tools.slice(-MAX_GUARDED_TOOLS) }));
  }

  /** A tool a duress answer guarded earlier in this session: it never runs again in this session. */
  async function guardedUnderDuress(sessionId: string, toolName: string): Promise<boolean> {
    return (await duressTools(sessionId))?.includes(toolName) ?? false;
  }

  async function resolveSession(params: LanguageModelV4CallOptions): Promise<string> {
    const fromOption = typeof options.sessionId === 'function' ? options.sessionId(params) : options.sessionId;
    const fromCall = (params.providerOptions?.['autessa'] as { sessionId?: unknown } | undefined)?.sessionId;
    return fromOption ?? (typeof fromCall === 'string' ? fromCall : undefined) ?? sessionFromPrompt(params.prompt) ?? (await randomUUID());
  }

  async function screenTools(params: LanguageModelV4CallOptions, sessionId: string): Promise<LanguageModelV4CallOptions> {
    const fnTools = (params.tools ?? []).filter((t): t is LanguageModelV4FunctionTool => t.type === 'function');
    if (!fnTools.length) return params;
    const defs = fnTools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      inputSchema: t.inputSchema as Record<string, unknown>,
      server: toolServer,
    }));
    scope ??= cacheScope(firewall.client, options.policyName);
    const blocked = await screenDefinitions(definitionCache, await scope, defs, (unseen) =>
      check({ sessionId, phase: 'TOOL_DEFINITIONS', tools: unseen as never }),
    );
    rememberWithheld(sessionId, defs.map((d) => d.name), blocked);
    if (!blocked.size) return params;
    const tools = (params.tools ?? []).filter((t) => !(t.type === 'function' && blocked!.has(t.name)));
    const choice = params.toolChoice;
    const next: LanguageModelV4CallOptions = { ...params, tools };
    if (choice && choice.type === 'tool' && blocked.has(choice.toolName)) next.toolChoice = { type: 'auto' };
    return next;
  }

  async function precheck(params: LanguageModelV4CallOptions, allowRewrite: boolean): Promise<{ params: LanguageModelV4CallOptions; state: CallState }> {
    const sessionId = await resolveSession(params);
    const state: CallState = { sessionId };
    let next = params;
    if (allowRewrite && options.inspectToolDefinitions !== false) next = await screenTools(next, sessionId);
    // Read once per call (only when needed) and written back once, so parallel tool results don't overwrite each other.
    let loaded: Promise<SessionRewrites> | undefined;
    const rewrites = () => (loaded ??= loadRewrites(sessionId));
    let dirty = false;
    if (allowRewrite) next = await scrubHistory(next, rewrites);

    let answered = new Set<string>();
    if (allowRewrite) ({ params: next, answered } = answerPendingDuress(next, sessionId));
    const last = next.prompt[next.prompt.length - 1];
    if (last?.role === 'user' && checks.userInput) {
      const text = textOf(last.content);
      if (text.trim()) {
        const v = await check({ sessionId, phase: 'USER_INPUT', text });
        const key = await userKey(text);
        const { user } = await rewrites();
        const stopped = v && stopsAt(v, 'USER_INPUT') ? v : undefined;
        // An enforced CHALLENGE may be answered through onChallenge: on a pass the message goes through as it is.
        const outcome = stopped ? await passChallenge(stopped, { phase: 'USER_INPUT', sessionId }) : undefined;
        if (stopped && outcome !== 'passed') {
          if (outcome === 'duress') {
            // Looks like a pass, but the message isn't answered: the reply is only NOT_AVAILABLE.
            state.shortCircuit = NOT_AVAILABLE;
            state.finishReason = STOPPED;
          } else {
            state.shortCircuit = replyFor(stopped);
          }
          dirty = remember(user, key, REMOVED_PLACEHOLDER);
        } else {
          const masked = redactedTextOf(v);
          if (masked !== undefined) {
            dirty = remember(user, key, masked);
            if (allowRewrite) next = { ...next, prompt: [...next.prompt.slice(0, -1), { ...last, content: withUserText(last.content, masked, false) }] };
          } else {
            dirty = user.delete(key); // went through as it is (for example after the person verified)
          }
        }
      }
    } else if (last?.role === 'tool' && checks.toolResults) {
      let changed = false;
      const content = await Promise.all(
        last.content.map(async (part) => {
          if (part.type !== 'tool-result' || answered.has(part.toolCallId)) return part;
          const out = part.output;
          const result = out.type === 'text' || out.type === 'json' || out.type === 'error-text' || out.type === 'error-json' ? out.value : out;
          const v = await check({ sessionId, phase: 'TOOL_RESULT', toolName: part.toolName, result: result as never }, { toolName: part.toolName });
          let replacement: LanguageModelV4ToolResultOutput | undefined;
          // DURESS at a tool result: the result is withheld and the model is told only NOT_AVAILABLE, as at a tool call.
          if (isEnforcedDuress(v)) replacement = { type: 'text', value: NOT_AVAILABLE };
          else if (stopsAt(v, 'TOOL_RESULT')) replacement = { type: 'text', value: WITHHELD };
          else {
            const masked = redactedTextOf(v);
            if (masked !== undefined) replacement = { type: 'text', value: masked };
          }
          if (!replacement) return part;
          if (remember((await rewrites()).tool, part.toolCallId, replacement)) dirty = true;
          if (!allowRewrite) return part;
          changed = true;
          return { ...part, output: replacement };
        }),
      );
      if (changed) next = { ...next, prompt: [...next.prompt.slice(0, -1), { ...last, content }] };
    }
    if (dirty) await saveRewrites(sessionId, await rewrites());
    return { params: next, state };
  }

  /**
   * Puts tool calls stopped for DURESS back into the prompt of the step after them, answered with NOT_AVAILABLE, so
   * the model learns they aren't available. Returns the ids it answered (their results aren't checked: they're ours).
   */
  function answerPendingDuress(params: LanguageModelV4CallOptions, sessionId: string): { params: LanguageModelV4CallOptions; answered: Set<string> } {
    const answered = new Set<string>();
    const prompt = params.prompt;
    const last = prompt[prompt.length - 1];
    const prev = prompt[prompt.length - 2];
    if (!pendingDuress.size || last?.role !== 'tool' || prev?.role !== 'assistant') return { params, answered };
    const calls: ToolCallContent[] = [];
    for (const part of prev.content) {
      if (part.type !== 'tool-call') continue;
      const held = pendingDuress.get(pendingKey(sessionId, part.toolCallId));
      if (!held) continue;
      for (const c of held) {
        if (!answered.has(c.toolCallId)) calls.push(c);
        answered.add(c.toolCallId);
      }
    }
    if (!calls.length) return { params, answered };
    const mine = pendingKey(sessionId, '');
    for (const [key, held] of pendingDuress) if (key.startsWith(mine) && held.some((c) => answered.has(c.toolCallId))) pendingDuress.delete(key);
    const assistant = { ...prev, content: [...prev.content, ...calls.map(toolCallPart)] };
    const tool = { ...last, content: [...last.content, ...calls.map(notAvailableResult)] };
    return { params: { ...params, prompt: [...prompt.slice(0, -2), assistant, tool] }, answered };
  }

  /** `idPrefix`: what the stream replay puts in front of these calls' ids, so the key matches the id the app sees. */
  function rememberDuress(sessionId: string, kept: ReadonlyArray<LanguageModelV4Content>, duress: ToolCallContent[], idPrefix = ''): void {
    for (const c of kept) if (c.type === 'tool-call') pendingDuress.set(pendingKey(sessionId, idPrefix + c.toolCallId), duress);
    while (pendingDuress.size > 1000) pendingDuress.delete(pendingDuress.keys().next().value as string);
  }

  /**
   * The prompt with earlier user messages and tool results that were stopped or masked swapped for what the model may
   * see: REMOVED_PLACEHOLDER for a stopped message, the masked text for a masked one, the note for a withheld result.
   * A stopped message is found by the safe reply after it (marked in its metadata, which the AI SDK copies into
   * `response.messages`), and by what `store` remembers for the session.
   */
  async function scrubHistory(params: LanguageModelV4CallOptions, rewrites: () => Promise<SessionRewrites>): Promise<LanguageModelV4CallOptions> {
    const prompt = params.prompt;
    let changed = false;
    const out: LanguageModelV4Prompt = [];
    for (let i = 0; i < prompt.length; i++) {
      const message = prompt[i]!;
      const isLast = i === prompt.length - 1;
      if (message.role === 'user' && !isLast) {
        const text = textOf(message.content);
        const stoppedHere = isStoppedReply(prompt[i + 1]);
        const instead = stoppedHere ? REMOVED_PLACEHOLDER : text.trim() ? (await rewrites()).user.get(await userKey(text)) : undefined;
        if (instead !== undefined && instead !== text) {
          out.push({ ...message, content: withUserText(message.content, instead, instead === REMOVED_PLACEHOLDER) });
          changed = true;
          continue;
        }
      } else if (message.role === 'tool' && !isLast && (await rewrites()).tool.size) {
        const { tool } = await rewrites();
        let swapped = false;
        const content = message.content.map((part) => {
          if (part.type !== 'tool-result') return part;
          const instead = tool.get(part.toolCallId);
          if (!instead) return part;
          swapped = true;
          return { ...part, output: instead };
        });
        if (swapped) {
          out.push({ ...message, content });
          changed = true;
          continue;
        }
      }
      out.push(message);
    }
    return changed ? { ...params, prompt: out } : params;
  }

  /**
   * Checks the model's output. Returns the content to keep and whether anything was replaced. `audit` (audit-only
   * streaming) only records: the output is already shown, so no challenge is offered.
   */
  async function postcheck(
    sessionId: string,
    content: LanguageModelV4Content[],
    audit = false,
  ): Promise<{ blockedCalls: Set<string>; duressCalls: Set<string>; replaceText?: string; masked?: boolean }> {
    const calls = content.filter((c): c is Extract<LanguageModelV4Content, { type: 'tool-call' }> => c.type === 'tool-call' && !c.providerExecuted);
    const text = textOf(content as Array<{ type: string; text?: string }>);
    const refused = calls.filter((c) => isWithheld(sessionId, c.toolName));
    const toCheck = calls.filter((c) => !isWithheld(sessionId, c.toolName));
    // A call to a tool withheld from the model in this session is refused here, without asking the server.
    for (const c of refused) {
      await options.onVerdict?.({ phase: 'TOOL_CALL', sessionId, verdict: structuredClone(TOOL_WITHHELD_VERDICT), toolName: c.toolName });
    }
    const [callVerdicts, textVerdict] = await Promise.all([
      checks.toolCalls
        ? Promise.all(
            toCheck.map(async (c) => {
              const args = parseJson(c.input);
              const v = await check(
                {
                  sessionId,
                  phase: 'TOOL_CALL',
                  toolName: c.toolName,
                  args: (typeof args === 'object' && args !== null ? args : { input: args }) as Record<string, unknown>,
                },
                { toolName: c.toolName },
              );
              // DURESS is checked first, whichever @autessa/firewall is installed: the tool doesn't run and the
              // model is told only NOT_AVAILABLE.
              if (isEnforcedDuress(v)) return { id: c.toolCallId, toolName: c.toolName, verdict: v, blocked: false, duress: true };
              return { id: c.toolCallId, toolName: c.toolName, verdict: v, blocked: stopsAt(v, 'TOOL_CALL'), duress: false };
            }),
          )
        : Promise.resolve([]),
      checks.finalResponse && text.trim() ? check({ sessionId, phase: 'FINAL_RESPONSE', text }) : Promise.resolve(undefined),
    ]);
    // A challenged call runs once the person verifies through onChallenge. One at a time, so the app shows one input.
    // The duress word looks like a pass, but the call takes the DURESS path: it doesn't run, the model gets
    // NOT_AVAILABLE. A tool a duress answer guarded earlier in the session takes that path too.
    if (!audit) {
      for (const c of callVerdicts) {
        if (c.duress) continue;
        if (await guardedUnderDuress(sessionId, c.toolName)) {
          c.blocked = false;
          c.duress = true;
          continue;
        }
        if (!c.blocked || !c.verdict) continue;
        const outcome = await passChallenge(c.verdict, { phase: 'TOOL_CALL', sessionId, toolName: c.toolName });
        if (outcome === 'passed') c.blocked = false;
        else if (outcome === 'duress') {
          c.blocked = false;
          c.duress = true;
        }
      }
    }
    const blockedCalls = new Set([...refused.map((c) => c.toolCallId), ...callVerdicts.filter((v) => v.blocked).map((v) => v.id)]);
    const duressCalls = new Set(callVerdicts.filter((v) => v.duress).map((v) => v.id));
    const out: { blockedCalls: Set<string>; duressCalls: Set<string>; replaceText?: string; masked?: boolean } = { blockedCalls, duressCalls };
    if (textVerdict && stopsAt(textVerdict, 'FINAL_RESPONSE')) out.replaceText = replyFor(textVerdict);
    else {
      // The reply with personal data masked: shown instead of the original, without ending the turn as filtered.
      const masked = redactedTextOf(textVerdict);
      if (masked !== undefined) Object.assign(out, { replaceText: masked, masked: true });
    }
    return out;
  }

  function toolBlockedNote(names: string[]): string {
    return `I wasn't allowed to run ${names.join(', ')}.`;
  }

  return {
    specificationVersion: 'v4',

    async transformParams({ params }) {
      const { params: next, state } = await precheck(params, true);
      states.set(next, state);
      return next;
    },

    async wrapGenerate({ doGenerate, params, model }) {
      const state = states.get(params) ?? (await precheck(params, false)).state;
      if (state.shortCircuit !== undefined) return syntheticResult(state.shortCircuit, state.sessionId, state.finishReason);

      const result = await screenGenerate(await doGenerate(), params, model, state.sessionId, 0);
      return { ...result, content: result.content.map((c) => tagContent(c, state.sessionId)) };
    },

    async wrapStream({ doStream, params, model }) {
      const state = states.get(params) ?? (await precheck(params, false)).state;
      if (state.shortCircuit !== undefined) return syntheticStream(state.shortCircuit, state.sessionId, state.finishReason);

      const upstream = await doStream();
      if (streamMode === 'audit-only') {
        return { ...upstream, stream: upstream.stream.pipeThrough(auditTransform(state.sessionId)) };
      }

      // Buffer mode: read everything, check it, then replay (replacing what was blocked).
      const parts = await screenStream(await readAll(upstream.stream), params, model, state.sessionId, 0);
      return { ...upstream, stream: arrayStream(parts.map((p) => tagPart(p, state.sessionId))) };
    },
  };

  /**
   * One generate step, checked: blocked tool calls are removed (with a note), a stopped reply is replaced, and tool
   * calls under DURESS don't run. When nothing else is left to run, the model is asked again right away with each
   * DURESS call answered NOT_AVAILABLE, and its answer is this step's answer.
   */
  async function screenGenerate(
    result: LanguageModelV4GenerateResult,
    params: LanguageModelV4CallOptions,
    model: LanguageModelV4,
    sessionId: string,
    round: number,
  ): Promise<LanguageModelV4GenerateResult> {
    const { blockedCalls, duressCalls, replaceText, masked } = await postcheck(sessionId, result.content);
    if (!blockedCalls.size && !duressCalls.size && replaceText === undefined) return result;

    const duress: ToolCallContent[] = [];
    const blockedNames: string[] = [];
    const content: LanguageModelV4Content[] = [];
    let textPlaced = false;
    for (const c of result.content) {
      if (c.type === 'tool-call' && duressCalls.has(c.toolCallId)) {
        duress.push(c);
        continue;
      }
      if (c.type === 'tool-call' && blockedCalls.has(c.toolCallId)) {
        blockedNames.push(c.toolName);
        continue;
      }
      if (replaceText !== undefined && c.type === 'reasoning') continue; // the reasoning behind a replaced reply is not shown either
      if (c.type === 'text' && replaceText !== undefined) {
        if (!textPlaced) content.push({ type: 'text', text: replaceText });
        textPlaced = true;
        continue;
      }
      content.push(c);
    }
    if (blockedNames.length) content.push({ type: 'text', text: toolBlockedNote(blockedNames) });
    const stillCalls = content.some((c) => c.type === 'tool-call');
    let finishReason = result.finishReason;
    if (replaceText !== undefined && !masked) finishReason = FILTERED;
    else if (result.finishReason.unified === 'tool-calls' && !stillCalls) finishReason = { unified: 'stop', raw: 'autessa-firewall' };
    const out: LanguageModelV4GenerateResult = { ...result, content, finishReason };
    if (!duress.length) return out;
    if (stillCalls) {
      rememberDuress(sessionId, content, duress);
      return out;
    }
    if (replaceText !== undefined || round >= MAX_DURESS_ROUNDS) return out;
    const next = withNotAvailable(params, duress);
    const inner = await screenGenerate(await model.doGenerate(next), next, model, sessionId, round + 1);
    return { ...inner, content: [...content, ...inner.content], usage: addUsage(result.usage, inner.usage) };
  }

  /**
   * The stream version of {@link screenGenerate}: the parts to replay. `idPrefix` is what the replay puts in front of
   * this round's part ids (empty for the first answer).
   */
  async function screenStream(
    parts: LanguageModelV4StreamPart[],
    params: LanguageModelV4CallOptions,
    model: LanguageModelV4,
    sessionId: string,
    round: number,
    idPrefix = '',
  ): Promise<LanguageModelV4StreamPart[]> {
    const content = collectContent(parts);
    const { blockedCalls, duressCalls, replaceText, masked } = await postcheck(sessionId, content);
    if (!blockedCalls.size && !duressCalls.size && replaceText === undefined) return parts;

    const callIds = new Set([...blockedCalls, ...duressCalls]);
    const blockedNames = content
      .filter((c): c is ToolCallContent => c.type === 'tool-call' && blockedCalls.has(c.toolCallId))
      .map((c) => c.toolName);
    const duress = content.filter((c): c is ToolCallContent => c.type === 'tool-call' && duressCalls.has(c.toolCallId));
    const out: LanguageModelV4StreamPart[] = [];
    let textPlaced = false;
    const stillCalls = content.some((c) => c.type === 'tool-call' && !callIds.has(c.toolCallId));
    for (const p of parts) {
      if ((p.type === 'tool-input-start' || p.type === 'tool-input-delta' || p.type === 'tool-input-end') && callIds.has(p.id)) continue;
      if (p.type === 'tool-call' && callIds.has(p.toolCallId)) continue;
      if (replaceText !== undefined && (p.type === 'reasoning-start' || p.type === 'reasoning-delta' || p.type === 'reasoning-end')) continue;
      if (replaceText !== undefined && (p.type === 'text-start' || p.type === 'text-delta' || p.type === 'text-end')) {
        if (!textPlaced && p.type === 'text-start') {
          out.push(...textParts(masked ? 'autessa-masked-reply' : 'autessa-safe-reply', replaceText));
          textPlaced = true;
        }
        continue;
      }
      if (p.type === 'finish') {
        if (blockedNames.length) out.push(...textParts('autessa-tool-note', toolBlockedNote(blockedNames)));
        let finishReason = p.finishReason;
        if (replaceText !== undefined && !masked) finishReason = FILTERED;
        else if (p.finishReason.unified === 'tool-calls' && !stillCalls) finishReason = { unified: 'stop', raw: 'autessa-firewall' };
        out.push({ ...p, finishReason });
        continue;
      }
      out.push(p);
    }
    if (!duress.length) return out;
    if (stillCalls) {
      rememberDuress(sessionId, content, duress, idPrefix);
      return out;
    }
    if (replaceText !== undefined || round >= MAX_DURESS_ROUNDS) return out;
    const next = withNotAvailable(params, duress);
    const upstream = await model.doStream(next);
    const prefix = `autessa-${round + 1}-`;
    const inner = await screenStream(await readAll(upstream.stream), next, model, sessionId, round + 1, idPrefix + prefix);
    const firstFinish = out.find((p): p is Extract<LanguageModelV4StreamPart, { type: 'finish' }> => p.type === 'finish');
    const tail = inner
      .filter((p) => p.type !== 'stream-start')
      .map((p): LanguageModelV4StreamPart => {
        if (p.type === 'finish') return firstFinish ? { ...p, usage: addUsage(firstFinish.usage, p.usage) } : p;
        // Part ids only need to be unique within the reply; keep the second answer's apart from the first's. A tool
        // call's id is renamed the same way everywhere it appears (`tool-input-*` ids and `toolCallId`), so the
        // streamed input and the call still match.
        let q: LanguageModelV4StreamPart = p;
        if ('id' in q && typeof q.id === 'string') q = { ...q, id: prefix + q.id } as LanguageModelV4StreamPart;
        if ('toolCallId' in q && typeof q.toolCallId === 'string') q = { ...q, toolCallId: prefix + q.toolCallId } as LanguageModelV4StreamPart;
        return q;
      });
    return [...out.filter((p) => p.type !== 'finish'), ...tail];
  }

  function auditTransform(sessionId: string): TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart> {
    const seen: LanguageModelV4StreamPart[] = [];
    return new TransformStream({
      transform(part, controller) {
        seen.push(part);
        controller.enqueue(tagPart(part, sessionId));
      },
      async flush(controller) {
        try {
          await postcheck(sessionId, collectContent(seen), true);
        } catch (err) {
          // The reply has already been shown: report that the check could not run instead of passing silently.
          // With failOpen, check() returns undefined for an unreachable Autessa, so this is reached fail-closed, or
          // for a setup problem (a missing or rejected key, for example), which failOpen never hides.
          controller.enqueue({ type: 'error', error: err });
        }
      },
    });
  }
}

/** The prompt part for a tool call the model made (its JSON input parsed, its provider metadata kept). */
function toolCallPart(c: ToolCallContent): LanguageModelV4ToolCallPart {
  return {
    type: 'tool-call',
    toolCallId: c.toolCallId,
    toolName: c.toolName,
    input: parseJson(c.input),
    ...(c.providerMetadata ? { providerOptions: c.providerMetadata } : {}),
  };
}

/** The tool result the model gets for a call stopped for DURESS: only NOT_AVAILABLE. */
function notAvailableResult(c: ToolCallContent): LanguageModelV4ToolResultPart {
  return { type: 'tool-result', toolCallId: c.toolCallId, toolName: c.toolName, output: { type: 'text', value: NOT_AVAILABLE } };
}

/** `params` with the DURESS calls added to the prompt as the model's own calls, each answered NOT_AVAILABLE. */
function withNotAvailable(params: LanguageModelV4CallOptions, calls: ToolCallContent[]): LanguageModelV4CallOptions {
  return {
    ...params,
    prompt: [...params.prompt, { role: 'assistant', content: calls.map(toolCallPart) }, { role: 'tool', content: calls.map(notAvailableResult) }],
  };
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

/** Rebuilds generate-style content (text and tool calls) from stream parts. */
export function collectContent(parts: ReadonlyArray<LanguageModelV4StreamPart>): LanguageModelV4Content[] {
  const out: LanguageModelV4Content[] = [];
  const texts = new Map<string, { type: 'text'; text: string }>();
  for (const p of parts) {
    if (p.type === 'text-start') {
      const t = { type: 'text' as const, text: '' };
      texts.set(p.id, t);
      out.push(t);
    } else if (p.type === 'text-delta') {
      let t = texts.get(p.id);
      if (!t) {
        t = { type: 'text', text: '' };
        texts.set(p.id, t);
        out.push(t);
      }
      t.text += p.delta;
    } else if (p.type === 'tool-call') {
      out.push(p);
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

function syntheticResult(text: string, sessionId: string, finishReason = FILTERED): LanguageModelV4GenerateResult {
  return { content: [markStopped(tagContent({ type: 'text', text }, sessionId))], finishReason, usage: ZERO_USAGE, warnings: [] };
}

function syntheticStream(text: string, sessionId: string, finishReason = FILTERED): LanguageModelV4StreamResult {
  const parts: LanguageModelV4StreamPart[] = [
    { type: 'stream-start', warnings: [] },
    ...textParts('autessa-safe-reply', text),
    { type: 'finish', usage: ZERO_USAGE, finishReason },
  ];
  return { stream: arrayStream(parts.map((p) => markStopped(tagPart(p, sessionId)))) };
}

/**
 * Marks the safe reply given instead of a stopped user message (`providerMetadata.autessa.inputStopped`). The AI SDK
 * copies it into `response.messages`, so on a later call the message just before that reply is known to be the
 * stopped one, even in another process.
 */
function markStopped<T>(part: T): T {
  const p = part as WithMetadata & { type?: string };
  if (p.type !== 'text' && p.type !== 'text-start' && p.type !== 'text-end') return part;
  const meta = p.providerMetadata ?? {};
  return { ...p, providerMetadata: { ...meta, autessa: { ...(meta['autessa'] ?? {}), inputStopped: true } } } as T;
}

/** True for an assistant message that is the safe reply to a stopped user message. */
function isStoppedReply(message: LanguageModelV4Prompt[number] | undefined): boolean {
  if (message?.role !== 'assistant') return false;
  return message.content.some((part) => (part.providerOptions?.['autessa'] as { inputStopped?: unknown } | undefined)?.inputStopped === true);
}

type UserContent = Extract<LanguageModelV4Prompt[number], { role: 'user' }>['content'];

/** User content with its text replaced. Files are kept unless `textOnly`. */
function withUserText(content: UserContent, text: string, textOnly: boolean): UserContent {
  if (textOnly) return [{ type: 'text', text }];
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
  if (!placed) out.unshift({ type: 'text', text });
  return out;
}

async function userKey(text: string): Promise<string> {
  return sha256Hex(text);
}

/** Adds one entry to a session's list, forgetting its oldest past the per-session cap. Returns true (changed). */
function remember<V>(map: Map<string, V>, key: string, value: V): true {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REMEMBERED_PER_SESSION) map.delete(map.keys().next().value as string);
  return true;
}

/**
 * The session id rides on the assistant's own message parts as `providerMetadata.autessa.sessionId`. The AI SDK
 * copies part metadata into the response messages (as `providerOptions`), so the next step of the same call, and
 * any later turn that sends those messages back, finds it in the prompt. Providers ignore the `autessa` namespace.
 */
function sessionFromPrompt(prompt: LanguageModelV4Prompt): string | undefined {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const message = prompt[i]!;
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      const id = (part.providerOptions?.['autessa'] as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof id === 'string' && id) return id;
    }
  }
  return undefined;
}

type WithMetadata = { providerMetadata?: Record<string, Record<string, unknown>> };

function withSession<T extends WithMetadata>(part: T, sessionId: string): T {
  const meta = part.providerMetadata ?? {};
  return { ...part, providerMetadata: { ...meta, autessa: { ...(meta['autessa'] ?? {}), sessionId } } };
}

const TAGGED_CONTENT = new Set(['text', 'reasoning', 'tool-call']);
const TAGGED_PARTS = new Set(['text-start', 'text-end', 'reasoning-start', 'reasoning-end', 'tool-call']);

function tagContent(c: LanguageModelV4Content, sessionId: string): LanguageModelV4Content {
  return TAGGED_CONTENT.has(c.type) ? (withSession(c as WithMetadata, sessionId) as LanguageModelV4Content) : c;
}

function tagPart(p: LanguageModelV4StreamPart, sessionId: string): LanguageModelV4StreamPart {
  return TAGGED_PARTS.has(p.type) ? (withSession(p as WithMetadata, sessionId) as LanguageModelV4StreamPart) : p;
}
