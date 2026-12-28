import {
  DEFAULT_WATCHER_CHATOPS_CONFIG,
  type NimbusWatcherChatopsToml,
} from "../../config/watcher-chatops-toml.ts";
import {
  createWatcherChatNotifier,
  FLUSH_REASON,
  NOT_RUNNING_REASON,
  type WatcherChatNotifier,
  type WatcherNoticePoster,
} from "../watcher-chat-notifier.ts";
import type { WatcherNotice } from "../watcher-engine.ts";

export const UUID_A = "0b9c1f7e-4d2a-4c55-9a3e-1f2d3c4b5a69";
export const UUID_B = "7c1d2e3f-aaaa-4bbb-8ccc-0123456789ab";
export const SEC = 1000;
export const MIN = 60 * SEC;

export function config(over: Partial<NimbusWatcherChatopsToml> = {}): NimbusWatcherChatopsToml {
  return {
    ...DEFAULT_WATCHER_CHATOPS_CONFIG,
    enabled: true,
    namespace: "platform",
    watchers: ["*"],
    ...over,
  };
}

export function notice(
  id: string,
  firedAt: number,
  over: Partial<WatcherNotice> = {},
): WatcherNotice {
  return {
    watcherId: id,
    name: "deploys",
    conditionType: "alert_fired",
    matchCount: 1,
    capped: false,
    firedAt,
    ...over,
  };
}

type Call = { text: string };
type Warn = { msg: string; counts: Record<string, number> };

export type Rig = {
  n: WatcherChatNotifier;
  calls: Call[];
  warns: Warn[];
  failures: unknown[];
  setNow(t: number): void;
  setPoster(p: WatcherNoticePoster): void;
};

export function rig(
  over: {
    config?: Partial<NimbusWatcherChatopsToml>;
    poster?: WatcherNoticePoster;
    onFailure?: (err: unknown) => void;
    warn?: (msg: string, counts: Record<string, number>) => void;
  } = {},
): Rig {
  let t = 0;
  const calls: Call[] = [];
  const warns: Warn[] = [];
  const failures: unknown[] = [];
  let behaviour: WatcherNoticePoster = over.poster ?? (async () => 1);
  const n = createWatcherChatNotifier({
    config: config(over.config),
    demo: false,
    now: () => t,
    onFailure:
      over.onFailure ??
      ((e) => {
        failures.push(e);
      }),
    warn:
      over.warn ??
      ((msg, counts) => {
        warns.push({ msg, counts });
      }),
  });
  if (n === undefined) throw new Error("rig: notifier is off");
  const poster: WatcherNoticePoster = async (text) => {
    calls.push({ text });
    return behaviour(text);
  };
  const settleOrig = n.settle.bind(n);
  n.settle = (p) => settleOrig(p === undefined ? undefined : poster);
  return {
    n,
    calls,
    warns,
    failures,
    setNow: (v) => {
      t = v;
    },
    setPoster: (p) => {
      behaviour = p;
    },
  };
}

export function flushWarn(r: Rig): Warn | undefined {
  return r.warns.find((w) => w.msg === FLUSH_REASON || w.msg === NOT_RUNNING_REASON);
}

export function counts(w: Warn | undefined): number[] {
  const c = w?.counts;
  if (c === undefined) return [];
  return [
    c["held"] ?? -1,
    c["attempted"] ?? -1,
    c["stale"] ?? -1,
    c["rateLimited"] ?? -1,
    c["heldCapDropped"] ?? -1,
  ];
}
