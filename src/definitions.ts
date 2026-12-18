import { sha256Hex, type AutessaClient } from '@autessa/core';
import { withheldToolNames, type InspectResponse } from '@autessa/firewall';

/** A tool definition as sent to the `TOOL_DEFINITIONS` check. */
export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
  server?: string;
}

/**
 * Remembers tool-definition verdicts per tool, so `autessaTools()` and `autessaFirewall()` check each
 * definition once. Entries are keyed by the API key, base URL, policy and the definition's content.
 */
export class ToolDefinitionCache {
  private readonly entries = new Map<string, boolean>();

  constructor(readonly maxEntries = 2000) {}

  get(key: string): boolean | undefined {
    return this.entries.get(key);
  }

  set(key: string, withheld: boolean): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, withheld);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** The cache shared by `autessaTools()` and `autessaFirewall()` unless you pass your own. */
export const sharedToolDefinitionCache = new ToolDefinitionCache();

/** A cache scope for one client and policy: the key itself is never stored, only a hash. */
export async function cacheScope(client: AutessaClient, policyName: string | undefined): Promise<string> {
  const apiKey = (client as unknown as { apiKey?: string }).apiKey ?? '';
  return sha256Hex([client.baseUrl, apiKey, policyName ?? ''].join('\n'));
}

/**
 * Checks only the definitions the cache has not seen, and returns the names to withhold.
 * `run` sends the check; it returns undefined when the firewall could not be reached and the caller allows that
 * (nothing is cached then).
 */
export async function screenDefinitions(
  cache: ToolDefinitionCache,
  scope: string,
  defs: ReadonlyArray<ToolDefinition>,
  run: (unseen: ToolDefinition[]) => Promise<InspectResponse | undefined>,
): Promise<Set<string>> {
  const keys = await Promise.all(
    defs.map((d) => sha256Hex(`${scope}\n${JSON.stringify([d.name, d.description ?? '', d.inputSchema ?? null])}`)),
  );
  const withheld = new Set<string>();
  const unseen: ToolDefinition[] = [];
  const unseenKeys: string[] = [];
  defs.forEach((d, i) => {
    const hit = cache.get(keys[i]!);
    if (hit === undefined) {
      unseen.push(d);
      unseenKeys.push(keys[i]!);
    } else if (hit) withheld.add(d.name);
  });
  if (unseen.length) {
    const verdict = await run(unseen);
    if (verdict) {
      const names = withheldToolNames(verdict, unseen);
      unseen.forEach((d, i) => {
        const w = names.has(d.name);
        cache.set(unseenKeys[i]!, w);
        if (w) withheld.add(d.name);
      });
    }
  }
  return withheld;
}
