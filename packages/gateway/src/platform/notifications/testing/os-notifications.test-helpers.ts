import type { NimbusNotificationsToml } from "../../../config/notifications-toml.ts";
import type { NotificationLogger, TimerHandle } from "../os-notifications.ts";
import type { NotificationBackend, NotificationProbeResult } from "../types.ts";

export const BODY_SENTINEL = "BODY-SENTINEL-indexed-ticket-title";
export const ON: NimbusNotificationsToml = { enabled: true, content: "full" };

export function fakeBackend(
  opts: {
    probe?: () => Promise<NotificationProbeResult>;
    send?: (title: string, body: string) => Promise<void>;
  } = {},
) {
  const sent: Array<{ title: string; body: string }> = [];
  let probes = 0;
  const backend: NotificationBackend = {
    id: "windows-toast",
    probe: () => {
      probes += 1;
      return opts.probe ? opts.probe() : Promise.resolve({ available: true });
    },
    send: (title, body) => {
      sent.push({ title, body });
      return opts.send ? opts.send(title, body) : Promise.resolve();
    },
  };
  return { backend, sent, probeCount: () => probes };
}

export function recordingLogger() {
  const lines: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
  const logger: NotificationLogger = {
    info: (obj, msg) => lines.push({ level: "info", obj, msg }),
    warn: (obj, msg) => lines.push({ level: "warn", obj, msg }),
  };
  return { logger, lines };
}

export function fakeClock(start = 1_000_000) {
  let t = start;
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  return {
    now: () => t,
    setTimer: (fn: () => void, delayMs: number): TimerHandle => {
      const entry = { at: t + delayMs, fn, cancelled: false };
      timers.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
    advance(ms: number) {
      t += ms;
    },
    /** Fire every live timer that is due. */
    fireDue() {
      for (const e of timers) {
        if (!e.cancelled && e.at <= t) {
          e.cancelled = true;
          e.fn();
        }
      }
    },
    live: () => timers.filter((e) => !e.cancelled),
  };
}
