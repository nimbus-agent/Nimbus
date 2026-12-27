/**
 * A Discord that answers like the real one: a page is newest first, `after` gives the messages
 * directly after that id and `before` the newest ones under it.
 */
import { type Provider, ProviderRateLimiter } from "../../sync/rate-limiter.ts";

const EPOCH = 1_420_070_400_000;
export const T0 = Date.UTC(2025, 7, 30, 10, 28, 52);

export type Message = Record<string, unknown> & { id: string };
export type Fault = () => Response;

export function idAt(ms: number, seq = 0): string {
  return String((BigInt(ms - EPOCH) << 22n) + BigInt(seq));
}

export function message(ms: number, extra: Record<string, unknown> = {}): Message {
  return {
    id: idAt(ms),
    content: "text",
    author: { id: "u1", username: "someone" },
    timestamp: new Date(ms).toISOString(),
    edited_timestamp: null,
    ...extra,
  };
}

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

export class FakeDiscord {
  /** Server id to its channels; a channel's messages, oldest first. */
  readonly servers: Record<string, Record<string, Message[]>> = {};
  readonly faults = new Map<string, Fault[]>();
  requests: string[] = [];
  /** The `before` of every request for older messages. */
  bounds: string[] = [];

  /** The next answers to `path` (`guilds`, `guild:<id>`, `channel:<id>`), before the real ones. */
  fault(path: string, ...answers: Fault[]): void {
    this.faults.set(path, answers);
  }

  private channel(id: string): Message[] {
    for (const s of Object.values(this.servers)) if (s[id] !== undefined) return s[id];
    return [];
  }

  readonly fetch = async (input: unknown): Promise<Response> => {
    const u = new URL(String(input));
    const guild = /\/guilds\/([^/]+)\/channels$/.exec(u.pathname)?.[1];
    const channel = /\/channels\/([^/]+)\/messages$/.exec(u.pathname)?.[1];
    let key = "guilds";
    if (guild !== undefined) key = `guild:${guild}`;
    else if (channel !== undefined) key = `channel:${channel}`;
    const after = u.searchParams.get("after");
    const before = u.searchParams.get("before");
    if (before !== null) this.bounds.push(before);
    const direction = before === null ? ">" : "<";
    this.requests.push(after === null && before === null ? key : `${key}${direction}`);
    const fault = this.faults.get(key)?.shift();
    if (fault !== undefined) return fault();
    if (guild !== undefined) {
      return json(Object.keys(this.servers[guild] ?? {}).map((id) => ({ id, type: 0 })));
    }
    if (channel === undefined) return json(Object.keys(this.servers).map((id) => ({ id })));
    const all = this.channel(channel);
    const limit = Number(u.searchParams.get("limit"));
    let page = all.slice(-limit);
    if (after !== null) page = all.filter((m) => BigInt(m.id) > BigInt(after)).slice(0, limit);
    if (before !== null) page = all.filter((m) => BigInt(m.id) < BigInt(before)).slice(-limit);
    return json(page.toReversed());
  };
}

export class RecordingLimiter extends ProviderRateLimiter {
  readonly penalties: Array<[Provider, number]> = [];
  override penalise(provider: Provider, retryAfterMs: number): void {
    this.penalties.push([provider, retryAfterMs]);
    super.penalise(provider, Math.min(retryAfterMs, 5));
  }
}

export const many = (n: number, from = T0): Message[] =>
  Array.from({ length: n }, (_, i) => message(from + i * 60_000));
