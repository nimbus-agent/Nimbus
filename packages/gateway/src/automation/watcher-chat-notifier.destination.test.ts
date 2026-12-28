import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_WATCHER_CHATOPS_CONFIG } from "../config/watcher-chatops-toml.ts";
import { config, notice, SEC, UUID_A } from "./testing/watcher-chat-notifier.test-helpers.ts";
import { createWatcherChatNotifier } from "./watcher-chat-notifier.ts";
import type { WatcherNotice } from "./watcher-engine.ts";

describe("I23 (d): the notifier module imports nothing from chatops and names no post tool", () => {
  test("source scan", () => {
    const path = join(import.meta.dir, "watcher-chat-notifier.ts");
    expect(existsSync(path)).toBe(true);
    const src = readFileSync(path, "utf8");
    const imports = src.split("\n").filter((l) => l.startsWith("import "));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).not.toContain("chatops/");
    expect(src).not.toMatch(/slack_chat_post|teams_chat_post|slack_views_open/);
    expect(src).not.toContain("postWatcherNotice");
  });

  test("gate 3 never reads the name", () => {
    const src = readFileSync(join(import.meta.dir, "watcher-chat-notifier.ts"), "utf8");
    const at = src.indexOf("private route(");
    const end = src.indexOf("private hold(");
    expect(at).toBeGreaterThan(0);
    expect(src.slice(at, end)).not.toMatch(/\.name\b/);
  });
});

describe("I23 (e): the destination comes only from construction", () => {
  test("a notice carrying namespace/channel fields posts to the constructed namespace only", async () => {
    const seen: unknown[][] = [];
    let t = 0;
    const n = createWatcherChatNotifier({
      config: config({ namespace: "platform" }),
      demo: false,
      now: () => t,
      onFailure: () => {},
      warn: () => {},
    });
    expect(n?.destination).toEqual({ kind: "namespace", namespace: "platform" });
    n?.settle(async (...args: unknown[]) => {
      seen.push(args);
      return 1;
    });
    const evil = {
      ...notice(UUID_A, 0),
      namespace: "other",
      channel: "C123",
      channelId: "C123",
      target: { kind: "originating" },
      platform: "teams",
    } as WatcherNotice;
    t = 10 * SEC;
    n?.notify(evil);
    await n?.whenIdle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(typeof seen[0]?.[0]).toBe("string");
    expect(String(seen[0]?.[0])).not.toContain("C123");
    expect(String(seen[0]?.[0])).not.toContain("other");
  });
});

describe("production wiring", () => {
  test("assemble builds the notifier from the config loader with demo: !syncEnabled", () => {
    const src = readFileSync(
      join(import.meta.dir, "../platform/assemble/scheduler-mesh.ts"),
      "utf8",
    );
    const at = src.indexOf("const watcherChatopsCfg =");
    expect(at).toBeGreaterThan(0);
    const block = src.slice(at, at + 1000);
    expect(block).toContain("loadNimbusWatcherChatopsFromConfigDir(paths.configDir)");
    expect(block).toContain("config: watcherChatopsCfg");
    expect(block).toContain("demo: !syncEnabled");
    expect(block).toContain("watcherChatopsDestination(watcherChatopsCfg)");
    expect(block).not.toContain("initialFailureTimes");
  });

  test("the test-only initialFailureTimes seam is gone from production source", () => {
    for (const f of ["watcher-chat-notifier.ts", "../platform/assemble/scheduler-mesh.ts"]) {
      expect(readFileSync(join(import.meta.dir, f), "utf8")).not.toContain("initialFailureTimes");
    }
  });
});

describe("I23 amendment: the pinned channel destination", () => {
  const PIN = "C0123ABCD";
  const base = { demo: false, onFailure: () => {} } as const;

  test("a valid pin gives a pinned destination that names no channel", () => {
    const n = createWatcherChatNotifier({
      ...base,
      config: config({ namespace: "", channel: PIN }),
      warn: () => {},
    });
    expect(n?.destination).toEqual({ kind: "pinned" });
    expect(JSON.stringify(n?.destination)).not.toContain(PIN);
  });

  test("(5) a demo gateway gets no handler even with a valid pin", () => {
    expect(
      createWatcherChatNotifier({
        demo: true,
        onFailure: () => {},
        config: config({ namespace: "", channel: PIN }),
        warn: () => {},
      }),
    ).toBeUndefined();
  });

  test("namespace and channel together: no handler, one boot warning with the reason", () => {
    const warns: string[] = [];
    const n = createWatcherChatNotifier({
      ...base,
      config: config({ namespace: "platform", channel: PIN }),
      warn: (m) => warns.push(m),
    });
    expect(n).toBeUndefined();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("not both");
  });

  test("an invalid pin: no handler, one warning, and no fallback to the namespace", () => {
    for (const channel of ["#general", "D0123456789", "C1"]) {
      const warns: string[] = [];
      const n = createWatcherChatNotifier({
        ...base,
        config: config({ namespace: "", channel }),
        warn: (m) => warns.push(m),
      });
      expect(n).toBeUndefined();
      expect(warns).toHaveLength(1);
    }
  });

  test("off or demo never warns (a quiet default)", () => {
    const warns: string[] = [];
    createWatcherChatNotifier({
      ...base,
      config: DEFAULT_WATCHER_CHATOPS_CONFIG,
      warn: (m) => warns.push(m),
    });
    createWatcherChatNotifier({
      demo: true,
      onFailure: () => {},
      config: config({ namespace: "a", channel: PIN }),
      warn: (m) => warns.push(m),
    });
    expect(warns).toEqual([]);
  });

  test("a notice carrying channel fields posts the fixed text through the one-argument poster", async () => {
    const seen: unknown[][] = [];
    let t = 0;
    const n = createWatcherChatNotifier({
      ...base,
      config: config({ namespace: "", channel: PIN }),
      now: () => t,
      warn: () => {},
    });
    n?.settle(async (...args: unknown[]) => {
      seen.push(args);
      return 1;
    });
    t = 10 * SEC;
    n?.notify({
      ...notice(UUID_A, 0),
      channel: "C_ATTACKER",
      channelId: "C_ATTACKER",
    } as WatcherNotice);
    await n?.whenIdle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(String(seen[0]?.[0])).not.toContain("C_ATTACKER");
  });
});
