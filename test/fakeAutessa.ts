import { scenarioSessionId } from '@autessa/firewall/testing';

/** A fake Autessa API for tests: route by path and firewall phase, record every call. */
export interface FakeCall {
  path: string;
  body: any;
  headers: Record<string, string>;
  /** The conversation id behind the signed session id of an inspect call. */
  conversation?: string;
}

export type Verdicts = Partial<Record<string, any | ((body: any) => any)>>;

/** Answers for other paths: return a body (200), or `{ status, body }`. */
export type Routes = Record<string, (body: any, url: URL) => any>;

export function fakeAutessa(opts: { verdicts?: Verdicts; tools?: any[]; invoke?: (name: string, body: any) => any; status?: number; routes?: Routes } = {}) {
  const calls: FakeCall[] = [];
  /** The sessions started: their conversation and person. Not in `calls`. */
  const started: Array<{ conversationId: string; subjectId?: string }> = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const json = (status: number, b: unknown) =>
      new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/clients/aaf/session/start' && !opts.status) {
      started.push(body);
      return json(200, { sessionId: scenarioSessionId(body.conversationId, body.subjectId), expiresAt: new Date(Date.now() + 8 * 24 * 3600 * 1000).toISOString() });
    }
    const signed = typeof body?.sessionId === 'string' && body.sessionId.startsWith('aafs1.') ? body.sessionId.split('.') : undefined;
    calls.push({ path: url.pathname, body, headers, ...(signed ? { conversation: decodeURIComponent(signed[2]) } : {}) });
    if (opts.status) return json(opts.status, { errors: ['Firewall unavailable'] });
    if (url.pathname === '/clients/aaf/inspect') {
      const v = opts.verdicts?.[body.phase];
      const out = typeof v === 'function' ? v(body) : v;
      return json(200, out ?? { action: 'ALLOW', enforced: true, findings: [] });
    }
    if (url.pathname === '/clients/agent-tools') return json(200, { tools: opts.tools ?? [] });
    const m = url.pathname.match(/^\/clients\/agent-tools\/([^/]+)\/invoke$/);
    if (m) return json(200, opts.invoke ? opts.invoke(decodeURIComponent(m[1]!), body) : { output: {}, isError: false });
    const route = opts.routes?.[url.pathname];
    if (route) {
      const out = route(body, url);
      return out && typeof out.status === 'number' ? json(out.status, out.body) : json(200, out);
    }
    return json(404, { errors: [`No fake for ${url.pathname}`] });
  };
  const phases = () => calls.filter((c) => c.path === '/clients/aaf/inspect').map((c) => c.body.phase);
  return { fetch: fetchFn as typeof fetch, calls, started, phases, client: { apiKey: 'key_test:secret_test', fetch: fetchFn as typeof fetch, sleep: async () => {} } };
}
