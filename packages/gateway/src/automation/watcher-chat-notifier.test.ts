import { describe, expect, test } from "bun:test";
import { toWireText } from "../chatops/escape-outbound.ts";
import { DEFAULT_WATCHER_CHATOPS_CONFIG } from "../config/watcher-chatops-toml.ts";
import {
  config,
  MIN,
  notice,
  rig,
  SEC,
  UUID_A,
  UUID_B,
} from "./testing/watcher-chat-notifier.test-helpers.ts";
import {
  createWatcherChatNotifier,
  sanitiseWatcherName,
  type WatcherNoticePoster,
  watcherNoticeText,
} from "./watcher-chat-notifier.ts";
import type { WatcherNotice } from "./watcher-engine.ts";

describe("default off and demo", () => {
  test("with no section the factory returns undefined", () => {
    expect(
      createWatcherChatNotifier({
        config: DEFAULT_WATCHER_CHATOPS_CONFIG,
        demo: false,
        onFailure: () => {},
        warn: () => {},
      }),
    ).toBeUndefined();
  });

  test("enabled with no namespace is undefined", () => {
    expect(
      createWatcherChatNotifier({
        config: config({ namespace: "" }),
        demo: false,
        onFailure: () => {},
        warn: () => {},
      }),
    ).toBeUndefined();
  });

  test("a demo gateway gets no handler at all", () => {
    expect(
      createWatcherChatNotifier({
        config: config(),
        demo: true,
        onFailure: () => {},
        warn: () => {},
      }),
    ).toBeUndefined();
  });
});

describe("the posted text", () => {
  test("the fixed template", () => {
    expect(watcherNoticeText(notice(UUID_A, 0), 0, false)).toBe(
      `Nimbus watcher "deploys" (${UUID_A}) fired: 1 new match(es) of alert_fired.`,
    );
    expect(watcherNoticeText(notice(UUID_A, 0, { matchCount: 2, capped: true }), 3, true)).toBe(
      `Nimbus watcher "deploys" (${UUID_A}) fired: 2 or more new match(es) of alert_fired. 3 earlier fire(s) not posted. (delayed: gateway was starting)`,
    );
  });

  test("an unknown condition type posts the generic phrase", () => {
    expect(watcherNoticeText(notice(UUID_A, 0, { conditionType: "<!here>" }), 0, false)).toContain(
      "of a watcher condition.",
    );
  });

  test("no item text: a notice cannot carry a title, service or summary into the text", () => {
    const item = "<!channel> SECRET title https://evil.example";
    const withItemFields = {
      ...notice(UUID_A, 0),
      title: item,
      service: "evil-service",
      summary: `evil-service: ${item}`,
    } as WatcherNotice;
    const text = watcherNoticeText(withItemFields, 0, false);
    expect(text).toBe(watcherNoticeText(notice(UUID_A, 0), 0, false));
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("evil");
  });

  const hostile: string[] = [
    "http://evil.example/x",
    "https://evil.example/login",
    "evil.example",
    "www.evil.com",
    "<!here>",
    "<!channel>",
    "<@U12345>",
    "<#C123>",
    "<https://x|y>",
    "@here",
    ":rotating_light:",
    "`code`",
    "*bold*",
    "_italic_",
    "~strike~",
    "line1\nline2",
    "a\rb",
    "a\u0000b",
    "a\tb",
    "name\u{202E}evil\u{200B}x",
    "שלום",
    "x".repeat(200),
    "- item",
  ];

  test.each(hostile)(
    "the name %j cannot produce a link, mention, markup or control character",
    (name) => {
      const text = watcherNoticeText(notice(UUID_A, 0, { name }), 0, false);
      const wire = toWireText("slack", text);
      const m =
        /^Nimbus watcher "([^"]*)" \(([A-Za-z0-9-]+)\) fired: 1 new match\(es\) of alert_fired\.$/.exec(
          wire,
        );
      expect(m).not.toBeNull();
      expect(m?.[1]).toMatch(/^[A-Za-z0-9 -]{1,48}$/);
      expect(m?.[2]).toBe(UUID_A);
      expect(wire).toBe(text);
    },
  );

  test("an all-symbol or non-ASCII name displays unnamed", () => {
    expect(sanitiseWatcherName("שלום")).toBe("unnamed");
    expect(sanitiseWatcherName("!!!")).toBe("unnamed");
    expect(sanitiseWatcherName("")).toBe("unnamed");
  });

  test("a 200 character name is cut to 48", () => {
    expect(sanitiseWatcherName("x".repeat(200))).toHaveLength(48);
  });

  test("the full id is always shown; an id outside the allowlist shows (id not shown)", () => {
    const hex32 = "0123456789abcdef0123456789abcdef";
    expect(watcherNoticeText(notice(UUID_A, 0), 0, false)).toContain(`(${UUID_A})`);
    expect(watcherNoticeText(notice(hex32, 0), 0, false)).toContain(`(${hex32})`);
    expect(watcherNoticeText(notice("bad id!<", 0), 0, false)).toContain("(id not shown)");
  });

  test("two watchers whose names sanitise to the same text are told apart by id", () => {
    const a = watcherNoticeText(notice(UUID_A, 0, { name: "Service [Prod]" }), 0, false);
    const b = watcherNoticeText(notice(UUID_B, 0, { name: "Service (Prod)" }), 0, false);
    expect(a).toContain('"Service Prod"');
    expect(b).toContain('"Service Prod"');
    expect(a).toContain(UUID_A);
    expect(b).toContain(UUID_B);
    expect(a).not.toBe(b);
  });
});

describe("opt-in by id only", () => {
  test("an id that is not listed never posts; the star posts all; matching is exact", async () => {
    const r = rig({ config: { watchers: [UUID_A] } });
    r.n.settle(async () => 1);
    r.setNow(10 * SEC);
    r.n.notify(notice(UUID_B, 0));
    r.n.notify(notice(UUID_A.toUpperCase(), 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(0);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(1);

    const all = rig({ config: { watchers: ["*"] } });
    all.n.settle(async () => 1);
    all.setNow(10 * SEC);
    all.n.notify(notice(UUID_A, 0));
    all.n.notify(notice(UUID_B, 0));
    await all.n.whenIdle();
    expect(all.calls).toHaveLength(2);
  });

  test("listing a name matches nothing; a watcher with a Hebrew name is enabled by its id", async () => {
    const r = rig({ config: { watchers: [UUID_A] } });
    r.n.settle(async () => 1);
    r.setNow(10 * SEC);
    r.n.notify(notice(UUID_B, 0, { name: UUID_A }));
    r.n.notify(notice(UUID_A, 0, { name: "שלום" }));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.text).toContain('"unnamed"');
    expect(r.calls[0]?.text).toContain(`(${UUID_A})`);
  });
});

describe("rate limits", () => {
  test("the second fire inside the interval is suppressed and counted once in the next notice", async () => {
    const r = rig({ config: { minIntervalMinutes: 60 } });
    r.n.settle(async () => 1);
    r.setNow(1 * MIN);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    r.setNow(10 * MIN);
    r.n.notify(notice(UUID_A, 0));
    r.n.notify(notice(UUID_A, 0));
    expect(r.calls).toHaveLength(1);
    expect(r.n.snapshot().suppressed[UUID_A]).toBe(2);
    r.setNow(70 * MIN);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]?.text).toContain("2 earlier fire(s) not posted.");
    expect(r.n.snapshot().suppressed[UUID_A] ?? 0).toBe(0);
  });

  test("the hourly cap holds across watchers and maps stay bounded by the watcher count", async () => {
    const r = rig({ config: { maxPerHour: 2 } });
    r.n.settle(async () => 1);
    r.setNow(1 * MIN);
    for (const id of ["w1", "w2", "w3", "w3", "w3"]) r.n.notify(notice(id, 0));
    await r.n.whenIdle();
    expect(r.calls).toHaveLength(2);
    const s = r.n.snapshot();
    expect(s.hourly).toBe(2);
    expect(Object.keys(s.suppressed)).toEqual(["w3"]);
    expect(s.suppressed["w3"]).toBe(3);
    expect(Object.keys(s.lastPostedAt).sort((a, b) => a.localeCompare(b))).toEqual(["w1", "w2"]);
  });

  test("S8: a fire while the previous post is still in flight does not post twice", async () => {
    let release: (n: number) => void = () => {};
    const r = rig({
      poster: () =>
        new Promise<number>((resolve) => {
          release = resolve;
        }),
    });
    r.n.settle(async () => 1);
    r.setNow(10 * SEC);
    r.n.notify(notice(UUID_A, 0));
    r.n.notify(notice(UUID_A, 0));
    expect(r.calls).toHaveLength(1);
    expect(r.n.snapshot().suppressed[UUID_A]).toBe(1);
    release(1);
    await r.n.whenIdle();
    expect(r.n.snapshot().inflight).toEqual([]);
  });
});

describe("edges", () => {
  test("held entries with the same lastHeldAt flush by watcher id", async () => {
    const r = rig();
    r.setNow(5 * SEC);
    r.n.notify(notice("wb", 0));
    r.n.notify(notice("wa", 0));
    r.setNow(6 * SEC);
    r.n.settle(async () => 1);
    await r.n.whenIdle();
    expect(r.calls.map((c) => /\((w[ab])\)/.exec(c.text)?.[1])).toEqual(["wa", "wb"]);
  });

  test("a match count that is not a safe integer reads 0, never NaN", () => {
    const text = watcherNoticeText(notice(UUID_A, 0, { matchCount: Number.NaN }), 0, false);
    expect(text).toContain("fired: 0 new match(es)");
  });

  test("a poster that resolves a non-number is a failure", async () => {
    const r = rig({ poster: (async () => "ok") as unknown as WatcherNoticePoster });
    r.n.settle(async () => 1);
    r.setNow(10 * SEC);
    r.n.notify(notice(UUID_A, 0));
    await r.n.whenIdle();
    expect(r.n.snapshot().failures).toBe(1);
    expect(r.n.snapshot().lastPostedAt[UUID_A]).toBeUndefined();
  });

  test("after settle(undefined) a live fire is dropped without a second log line", () => {
    const r = rig();
    r.n.settle(undefined);
    r.setNow(10 * SEC);
    r.n.notify(notice(UUID_A, 0));
    expect(r.n.snapshot().suppressed[UUID_A]).toBeUndefined();
    expect(r.warns).toHaveLength(1);
  });
});

describe("containment", () => {
  test("a poster that throws synchronously or rejects never escapes notify()", async () => {
    const sync = rig();
    sync.n.settle(() => {
      throw new Error("sync throw");
    });
    // The rig wraps the poster; replace its behaviour instead.
    sync.setPoster(() => {
      throw new Error("sync throw");
    });
    sync.setNow(10 * SEC);
    expect(() => sync.n.notify(notice(UUID_A, 0))).not.toThrow();
    await sync.n.whenIdle();
    expect(sync.failures).toHaveLength(1);
  });

  test("an onFailure that throws or returns a rejected promise never escapes", async () => {
    const r1 = rig({
      poster: async () => {
        throw new Error("x");
      },
      onFailure: () => {
        throw new Error("logger broke");
      },
    });
    r1.n.settle(async () => 1);
    r1.setNow(10 * SEC);
    expect(() => r1.n.notify(notice(UUID_A, 0))).not.toThrow();
    await r1.n.whenIdle();

    const r2 = rig({
      poster: async () => {
        throw new Error("x");
      },
      onFailure: (() => Promise.reject(new Error("async logger broke"))) as (e: unknown) => void,
    });
    r2.n.settle(async () => 1);
    r2.setNow(10 * SEC);
    expect(() => r2.n.notify(notice(UUID_A, 0))).not.toThrow();
    await r2.n.whenIdle();
    await Promise.resolve();
  });

  test("a throwing warn logger never escapes settle", () => {
    const r = rig({
      warn: () => {
        throw new Error("warn broke");
      },
    });
    r.n.notify(notice(UUID_A, 0));
    expect(() => r.n.settle(undefined)).not.toThrow();
  });

  test("settle(undefined) means no post and no throw", () => {
    const r = rig();
    r.n.settle(undefined);
    expect(() => r.n.notify(notice(UUID_A, 0))).not.toThrow();
    expect(r.calls).toHaveLength(0);
  });
});
