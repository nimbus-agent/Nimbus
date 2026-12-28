import { type ConnectionPollerOptions, startConnectionPoller } from "../connection-poller.ts";
import type { ConnectionSource, ObservedConnection } from "../types.ts";

export type Answers = Record<string, string[] | Error>;

export const conn = (
  remoteIp: string,
  remotePort = 443,
  localPort = 50_000,
  pid = 7,
): ObservedConnection => ({
  pid,
  localPort,
  remoteIp,
  remotePort,
});

/** Lets every settled resolver promise run its handlers. */
export const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

export function harness(
  declared: readonly string[],
  answers: Answers,
  over: Partial<ConnectionPollerOptions> = {},
) {
  let clock = 1_000;
  let table: ObservedConnection[] = [];
  let polls = 0;
  let closes = 0;
  const events: string[] = [];
  const resolved: string[] = [];
  const logs: string[] = [];
  const source: ConnectionSource = {
    poll: () => {
      polls += 1;
      return table;
    },
    close: () => {
      closes += 1;
    },
  };
  const poller = startConnectionPoller({
    source,
    declared,
    observer: {
      used: (host, port) => events.push(`used ${host}:${String(port)}`),
      unmatched: (ip, port) => events.push(`unmatched ${ip}:${String(port)}`),
    },
    periodMs: 0,
    now: () => clock,
    log: (line) => logs.push(line),
    resolve: (host) => {
      resolved.push(host);
      const a = answers[host];
      if (a === undefined) return Promise.reject(new Error(`no answer for ${host}`));
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    },
    ...over,
  });
  return {
    poller,
    events,
    resolved,
    logs,
    set: (rows: ObservedConnection[]) => {
      table = rows;
    },
    tick: (ms: number) => {
      clock += ms;
    },
    polls: () => polls,
    closes: () => closes,
  };
}
