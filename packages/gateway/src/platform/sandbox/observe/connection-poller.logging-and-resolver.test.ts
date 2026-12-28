import { describe, expect, test } from "bun:test";
import { formatIpv6 } from "./address.ts";
import {
  canonicalIp,
  declaredTargets,
  FIRST_RESOLVE_WAIT_MS,
  MAX_CONSECUTIVE_POLL_ERRORS,
  RESOLVE_REFRESH_MS,
  startConnectionPoller,
} from "./connection-poller.ts";
import { type Answers, conn, harness, settle } from "./testing/connection-poller.test-helpers.ts";
import type { ObservedConnection } from "./types.ts";

/** Collects unhandled rejections while `body` runs, then lets a few turns pass. */
async function unhandledDuring(body: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onRejection);
  try {
    await body();
    for (let i = 0; i < 3; i += 1) await settle();
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  return seen;
}

const throwingLog = (): void => {
  throw new Error("stderr is gone");
};

describe("a log that throws", () => {
  test("a failed lookup's log line escapes nothing, and later refreshes and matches still happen", async () => {
    const answers: Answers = { "api.github.com": new Error("ENOTFOUND") };
    const h = harness(["api.github.com"], answers, { log: throwingLog });
    const rejections = await unhandledDuring(async () => {
      await settle();
      answers["api.github.com"] = ["140.82.112.5"];
      h.tick(RESOLVE_REFRESH_MS);
      h.poller.pollNow();
      await settle();
      h.set([conn("140.82.112.5")]);
      h.poller.pollNow();
    });
    expect(rejections).toEqual([]);
    expect(h.resolved).toEqual(["api.github.com", "api.github.com"]);
    expect(h.events).toEqual(["used api.github.com:443"]);
  });

  test("the error-budget halt still reports what it held and closes the source", async () => {
    let polls = 0;
    let closes = 0;
    const events: string[] = [];
    let hang: Promise<string[]> | null = null;
    const p = startConnectionPoller({
      source: {
        poll: () => {
          polls += 1;
          if (polls === 1) return [conn("203.0.113.7")];
          throw new Error("table unreadable");
        },
        close: () => {
          closes += 1;
        },
      },
      declared: ["api.github.com"],
      observer: {
        used: () => undefined,
        unmatched: (ip, port) => events.push(`unmatched ${ip}:${String(port)}`),
      },
      periodMs: 0,
      log: throwingLog,
      resolve: () => {
        hang = new Promise<string[]>(() => undefined);
        return hang;
      },
    });
    for (let i = 0; i <= MAX_CONSECUTIVE_POLL_ERRORS + 2; i += 1) p.pollNow();
    expect(hang).not.toBeNull();
    expect(polls).toBe(MAX_CONSECUTIVE_POLL_ERRORS + 1);
    expect(closes).toBe(1);
    expect(events).toEqual(["unmatched 203.0.113.7:443"]);
    p.stop();
    expect(closes).toBe(1);
  });
});

describe("per-host readiness", () => {
  test("a slow name holds only connections it could be; those are judged after the wait", async () => {
    let clock = 1_000;
    const events: string[] = [];
    const rows: ObservedConnection[] = [];
    const p = startConnectionPoller({
      source: { poll: () => rows, close: () => undefined },
      declared: ["fast.example.com:443", "slow.example.com:8443"],
      observer: {
        used: (host, port) => events.push(`used ${host}:${String(port)}`),
        unmatched: (ip, port) => events.push(`unmatched ${ip}:${String(port)}`),
      },
      periodMs: 0,
      now: () => clock,
      resolve: (host) =>
        host === "fast.example.com"
          ? Promise.resolve(["198.51.100.1"])
          : new Promise<string[]>(() => undefined),
    });
    await settle();
    rows.push(conn("198.51.100.1", 443, 1), conn("203.0.113.7", 8443, 2));
    p.pollNow();
    // The fast host's connection at once; the one on slow's port waits for slow.
    expect(events).toEqual(["used fast.example.com:443"]);
    clock += FIRST_RESOLVE_WAIT_MS - 1;
    p.pollNow();
    expect(events).toHaveLength(1);
    clock += 1;
    p.pollNow();
    expect(events).toEqual(["used fast.example.com:443", "unmatched 203.0.113.7:8443"]);
    p.stop();
  });
});

describe("the sources' mapped-address form", () => {
  test("formatIpv6 prints an IPv4-mapped address dotted, the only mapped form canonicalIp knows", () => {
    // Both sources print every IPv6 remote through formatIpv6 (both import it from address.ts).
    const buf = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 140, 82, 112, 6]);
    const text = formatIpv6(buf, 0);
    expect(text).toBe("::ffff:140.82.112.6");
    expect(canonicalIp(text)).toBe("140.82.112.6");
    const loop = formatIpv6(
      Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1]),
      0,
    );
    expect(canonicalIp(loop)).toBe("127.0.0.1");
  });
});

/**
 * I29 / I50 stated bound: the only outbound request observation makes is a forward lookup of a
 * name the policy declares. Never a remote address, never a reverse lookup, never a wildcard.
 */
describe("the resolver sees declared names only", () => {
  test("across start, refreshes and many unmatched connections, every lookup is a declared host", async () => {
    const declared = [
      "api.github.com:443",
      "Uploads.GitHub.com.:8443",
      "*.blob.core.windows.net:443",
      "203.0.113.50:443",
      "api.github.com:80",
    ];
    const h = harness(declared, {
      "api.github.com": ["140.82.112.5"],
      "uploads.github.com": ["140.82.112.6"],
    });
    await settle();
    for (let i = 0; i < 5; i += 1) {
      h.set([conn(`198.51.100.${String(i)}`, 443, i), conn("140.82.112.5", 22, 100 + i)]);
      h.poller.pollNow();
      h.tick(RESOLVE_REFRESH_MS);
      h.poller.pollNow();
      await settle();
    }
    h.poller.stop();
    const allowed = new Set(
      declaredTargets(declared)
        .map((t) => t.host)
        .filter((host) => !host.includes("*") && host !== "203.0.113.50"),
    );
    expect([...allowed].sort((a, b) => (a < b ? -1 : 1))).toEqual([
      "api.github.com",
      "uploads.github.com",
    ]);
    expect(h.resolved.length).toBeGreaterThan(0);
    for (const host of h.resolved) expect(allowed.has(host)).toBe(true);
    // One lookup per distinct name per refresh, whatever ports or connections there were.
    expect(h.resolved.filter((x) => x === "api.github.com")).toHaveLength(6);
  });

  test("declaredTargets parses each entry as the policy does, and drops what cannot be looked up", () => {
    expect(
      declaredTargets(["API.github.com", "a.com:80", "*.x.example.com:443", "bad:port", ":443"]),
    ).toEqual([
      { host: "api.github.com", port: 443 },
      { host: "a.com", port: 80 },
    ]);
  });
});
