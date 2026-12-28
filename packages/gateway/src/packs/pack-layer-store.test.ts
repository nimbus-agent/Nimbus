import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getLayeredConfig } from "../config/layered-config.ts";
import { loadNimbusDecisionsFromConfigDir } from "../config/nimbus-toml.ts";
import { writeUtf8FileAtomicReplace } from "../config/toml-section-writer.ts";
import { createPackLayerStore } from "./pack-layer-store.ts";
import {
  CONF,
  refusal,
  setupPackLayerStoreTests,
} from "./testing/pack-layer-store.test-helpers.ts";

const JOB = (name: string) =>
  `[[fleet.job]]\nname = "${name}"\nagent = "standup"\ninterval_seconds = 86400\n`;

const fixture = setupPackLayerStoreTests();
const { profileDir, packFile, activeFile, writeActive, wired } = fixture;

const readActive = (profile = "default"): unknown =>
  JSON.parse(readFileSync(activeFile(profile), "utf8"));

describe("setPackLayer", () => {
  test("set writes the file and active.json, and the value applies", () => {
    const store = wired();
    const r = store.setPackLayer("default", "pm", CONF("0.55"));
    expect(r.path).toBe(packFile("pm"));
    expect(readFileSync(packFile("pm"), "utf8")).toBe(CONF("0.55"));
    expect(readActive()).toEqual({ version: 1, packs: ["pm"] });
    expect(typeof r.snapshotVersion).toBe("number");
    expect(loadNimbusDecisionsFromConfigDir(fixture.dir).minConfidence).toBe(0.55);
    // Re-setting does not list the id twice.
    store.setPackLayer("default", "pm", CONF("0.6"));
    expect(readActive()).toEqual({ version: 1, packs: ["pm"] });
    expect(loadNimbusDecisionsFromConfigDir(fixture.dir).minConfidence).toBe(0.6);
  });

  test("never touches the user's files", () => {
    writeFileSync(join(fixture.dir, "nimbus.toml"), CONF("0.4"));
    writeFileSync(join(fixture.dir, "nimbus.work.toml"), CONF("0.45"));
    const fingerprint = (name: string) => {
      const p = join(fixture.dir, name);
      return [createHash("sha256").update(readFileSync(p)).digest("hex"), statSync(p).mtimeMs];
    };
    const before = [fingerprint("nimbus.toml"), fingerprint("nimbus.work.toml")];
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"));
    store.setPackLayer("work", "pm", CONF("0.55"));
    store.removePackLayer("default", "pm");
    store.removePackLayer("work", "pm");
    expect([fingerprint("nimbus.toml"), fingerprint("nimbus.work.toml")]).toEqual(before);
  });

  test("refuses off-list keys, naming them, and writes nothing", () => {
    const store = wired();
    const err = refusal(() =>
      store.setPackLayer("default", "pm", "[llm]\nprefer_local = false\n[fleet]\nbogus = 1\n"),
    );
    expect(err.message).toContain("[llm]");
    expect(err.problems.join("\n")).toContain("[fleet] bogus is not pack-settable");
    expect(err.message).toBe(err.problems.join("; "));
    expect(existsSync(join(fixture.dir, "packs"))).toBe(false);
  });

  test("two packs may both set [agents] visible", () => {
    const store = wired();
    store.setPackLayer("default", "ops", '[agents]\nvisible = ["oncall"]\n');
    expect(() =>
      store.setPackLayer("default", "data", '[agents]\nvisible = ["decisions"]\n'),
    ).not.toThrow();
    expect(existsSync(packFile("ops"))).toBe(true);
    expect(existsSync(packFile("data"))).toBe(true);
  });

  test("two packs mapping one source to different kinds conflict; the same kind unions", () => {
    const map = (kind: string): string => `[sources]\nmap = ["readwise:highlight=${kind}"]\n`;
    const store = wired();
    store.setPackLayer("default", "a", map("note"));
    const err = refusal(() => store.setPackLayer("default", "b", map("doc")));
    expect(err.reason).toBe("conflict");
    expect(err.problems).toContain("[sources] map readwise:highlight: pack a maps it to note");
    expect(() => store.setPackLayer("default", "b", map("note"))).not.toThrow();
  });

  test("refuses conflicting scalars and job names, even when the user's file sets the key", () => {
    writeFileSync(join(fixture.dir, "nimbus.toml"), "[fleet]\nretention_days = 30\n");
    const store = wired();
    store.setPackLayer("default", "a", `[fleet]\nretention_days = 7\n${JOB("daily")}`);
    const scalar = refusal(() =>
      store.setPackLayer("default", "b", "[fleet]\nretention_days = 14\n"),
    );
    expect(scalar.problems).toContain("[fleet] retention_days: pack a sets 7");
    const job = refusal(() => store.setPackLayer("default", "b", JOB("daily")));
    expect(job.problems).toContain("[[fleet.job]] daily is also set by pack a");
    expect(existsSync(packFile("b"))).toBe(false);
    expect(readActive()).toEqual({ version: 1, packs: ["a"] });
  });

  test("equal values and self-updates do not conflict", () => {
    const store = wired();
    store.setPackLayer(
      "default",
      "a",
      `[fleet]\nenabled = true\nretention_days = 7\n${CONF("0.7")}`,
    );
    store.setPackLayer("default", "b", `[fleet]\nenabled = true\n${CONF("0.70")}`);
    // A self-update with a changed value: no other pack sets retention_days.
    store.setPackLayer(
      "default",
      "a",
      `[fleet]\nenabled = true\nretention_days = 9\n${CONF("0.7")}`,
    );
    const conflict = refusal(() =>
      store.setPackLayer("default", "c", `[fleet]\nenabled = true\n${CONF("0.9")}`),
    );
    // Every disagreeing pack is named; the agreeing `enabled` is not.
    expect(conflict.problems).toEqual([
      "[decisions] min_confidence: pack a sets 0.7",
      "[decisions] min_confidence: pack b sets 0.7",
    ]);
    expect(readActive()).toEqual({ version: 1, packs: ["a", "b"] });
  });

  test("a tampered pack is not compared against", () => {
    const store = wired();
    store.setPackLayer("default", "a", "[fleet]\nretention_days = 7\n");
    writeFileSync(packFile("a"), "[fleet]\nretention_days = 7\n[llm]\nprefer_local = false\n");
    expect(() =>
      store.setPackLayer("default", "b", "[fleet]\nretention_days = 14\n"),
    ).not.toThrow();
  });

  test("refuses a bad id or profile before any filesystem write", () => {
    const store = wired();
    for (const [profile, id] of [
      ["default", "../x"],
      ["default", "PM"],
      ["../w", "pm"],
    ] as const) {
      const err = refusal(() => store.setPackLayer(profile, id, CONF("0.5")));
      expect(err.problems).toHaveLength(1);
      refusal(() => store.removePackLayer(profile, id));
    }
    expect(existsSync(join(fixture.dir, "packs"))).toBe(false);
  });

  test("a pack for another profile is stored but not applied", () => {
    writeFileSync(join(fixture.dir, "nimbus.toml"), CONF("0.4"));
    const store = wired();
    const before = getLayeredConfig(fixture.dir).snapshot().version;
    const r = store.setPackLayer("work", "pm", CONF("0.55"));
    expect(r.snapshotVersion).toBeNull();
    expect(existsSync(packFile("pm", "work"))).toBe(true);
    expect(loadNimbusDecisionsFromConfigDir(fixture.dir).minConfidence).toBe(0.4);
    expect(getLayeredConfig(fixture.dir).snapshot().version).toBe(before);
  });

  test("the default onChange matches the running profile exactly", () => {
    const store = wired("default");
    // On Linux `Default` is a different directory the running reader never reads.
    expect(store.setPackLayer("Default", "pm", CONF("0.5")).snapshotVersion).toBeNull();
    expect(typeof store.setPackLayer("default", "pm", CONF("0.5")).snapshotVersion).toBe("number");
  });

  test("with no reader registered, the default onChange returns null", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    expect(store.setPackLayer("default", "pm", CONF("0.5")).snapshotVersion).toBeNull();
  });

  test("a custom onChange and checkJobs are used", () => {
    const seen: string[] = [];
    const store = createPackLayerStore({
      configDir: fixture.dir,
      checkJobs: () => ["no jobs here"],
      onChange: (profile) => {
        seen.push(profile);
        return 42;
      },
    });
    expect(store.setPackLayer("default", "pm", CONF("0.5")).snapshotVersion).toBe(42);
    expect(refusal(() => store.setPackLayer("default", "q", JOB("d"))).problems).toEqual([
      "no jobs here",
    ]);
    expect(store.removePackLayer("default", "pm").snapshotVersion).toBe(42);
    expect(store.removePackLayer("default", "pm").snapshotVersion).toBeNull();
    expect(seen).toEqual(["default", "default"]);
  });
});

describe("removePackLayer", () => {
  test("remove drops the entry, then the file", () => {
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"));
    store.setPackLayer("default", "qa", "[fleet]\nenabled = true\n");
    const r = store.removePackLayer("default", "pm");
    expect(r.removed).toBe(true);
    expect(r.path).toBe(packFile("pm"));
    expect(typeof r.snapshotVersion).toBe("number");
    expect(existsSync(packFile("pm"))).toBe(false);
    expect(readActive()).toEqual({ version: 1, packs: ["qa"] });
    expect(loadNimbusDecisionsFromConfigDir(fixture.dir).minConfidence).toBe(0.3);
  });

  test("removing an absent pack returns removed:false and writes nothing", () => {
    const store = wired();
    const r = store.removePackLayer("default", "pm");
    expect(r).toEqual({ path: packFile("pm"), snapshotVersion: null, removed: false });
    expect(existsSync(join(fixture.dir, "packs"))).toBe(false);
  });

  test("remove tolerates a missing file", () => {
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"));
    unlinkSync(packFile("pm"));
    expect(store.removePackLayer("default", "pm").removed).toBe(true);
    expect(readActive()).toEqual({ version: 1, packs: [] });
  });

  test("an unlisted leftover file is removed", () => {
    const store = wired();
    mkdirSync(profileDir(), { recursive: true });
    writeFileSync(packFile("pm"), CONF("0.5"));
    expect(store.removePackLayer("default", "pm").removed).toBe(true);
    expect(existsSync(packFile("pm"))).toBe(false);
    expect(existsSync(activeFile())).toBe(false);
  });
});

describe("PackLayerRefusedError", () => {
  test("every refusal is a PackLayerRefusedError", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    store.setPackLayer("default", "a", "[fleet]\nretention_days = 7\n");
    const cases: (() => unknown)[] = [
      () => store.setPackLayer("default", "Bad", CONF("0.5")),
      () => store.setPackLayer("Bad/", "a", CONF("0.5")),
      () => store.setPackLayer("default", "b", "[llm]\nprefer_local = true\n"),
      () => store.setPackLayer("default", "b", "[fleet]\nretention_days = 9\n"),
    ];
    for (const c of cases) {
      const err = refusal(c);
      expect(err.name).toBe("PackLayerRefusedError");
      expect(err.problems.length).toBeGreaterThan(0);
    }
    writeActive("{");
    refusal(() => store.setPackLayer("default", "b", CONF("0.5")));
  });
});

describe("record sidecar and checkPackLayer", () => {
  const recordFile = (id: string, profile = "default") =>
    join(profileDir(profile), `${id}.pack.json`);

  test("checkPackLayer returns the same problems setPackLayer would throw, and writes nothing", () => {
    const store = wired();
    store.setPackLayer("default", "a", CONF("0.7"));
    const before = readdirSync(profileDir());
    const cases: Array<{
      profile: string;
      id: string;
      fragment: string;
      reason: "invalid" | "conflict";
    }> = [
      { profile: "default", id: "b", fragment: CONF("0.8"), reason: "conflict" },
      { profile: "default", id: "c", fragment: "[fleet]\nbogus = 1\n", reason: "invalid" },
      { profile: "default", id: "Bad Id", fragment: CONF("0.7"), reason: "invalid" },
      { profile: "bad/profile", id: "d", fragment: CONF("0.7"), reason: "invalid" },
    ];
    for (const c of cases) {
      const check = store.checkPackLayer(c.profile, c.id, c.fragment);
      expect(check.ok).toBe(false);
      if (check.ok) continue;
      expect(check.reason).toBe(c.reason);
      const err = refusal(() => store.setPackLayer(c.profile, c.id, c.fragment));
      expect(err.reason).toBe(c.reason);
      expect(err.problems).toEqual(check.problems);
    }
    expect(readdirSync(profileDir()).sort()).toEqual(before.sort());
    expect(store.checkPackLayer("default", "ok", CONF("0.7"))).toEqual({ ok: true });
  });

  test("checkPackLayer reports an unreadable active.json", () => {
    const store = wired();
    writeActive("{");
    expect(store.checkPackLayer("default", "pm", CONF("0.5"))).toEqual({
      ok: false,
      reason: "store",
      problems: ["active.json is not valid JSON"],
    });
    expect(refusal(() => store.setPackLayer("default", "pm", CONF("0.5"))).reason).toBe("store");
  });

  test('removePackLayer with an unreadable active.json throws reason "store"', () => {
    const store = wired();
    writeActive("{");
    expect(refusal(() => store.removePackLayer("default", "pm")).reason).toBe("store");
    expect(refusal(() => store.removePackLayer("default", "nope")).reason).toBe("store");
  });

  test("setPackLayer with a record writes toml, then record, then active.json", () => {
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"), { record: '{"v":1}\n' });
    expect(existsSync(packFile("pm"))).toBe(true);
    expect(existsSync(recordFile("pm"))).toBe(true);
    expect(readActive()).toEqual({ version: 1, packs: ["pm"] });
    expect(store.readPackRecord("default", "pm")).toBe('{"v":1}\n');
  });

  test("write order: a failure writing the record leaves the pack unlisted", () => {
    // The real writer replaces even a directory, so the failure is injected at the writer.
    const store = createPackLayerStore({
      configDir: fixture.dir,
      writeFile: (path, content) => {
        if (path.endsWith(".pack.json")) throw new Error("disk full");
        writeUtf8FileAtomicReplace(path, content);
      },
    });
    expect(() => store.setPackLayer("default", "pm", CONF("0.55"), { record: "{}" })).toThrow();
    expect(existsSync(activeFile())).toBe(false);
  });

  test("removePackLayer deletes the record too, delisting first", () => {
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"), { record: "{}" });
    const r = store.removePackLayer("default", "pm");
    expect(r.removed).toBe(true);
    expect(existsSync(packFile("pm"))).toBe(false);
    expect(existsSync(recordFile("pm"))).toBe(false);
    expect(readActive()).toEqual({ version: 1, packs: [] });
  });

  test("removePackLayer on an id that is not installed returns removed false and touches nothing", () => {
    const store = wired();
    const r = store.removePackLayer("default", "ghost");
    expect(r.removed).toBe(false);
    expect(existsSync(activeFile())).toBe(false);
  });

  test("readPackLayerText returns the raw on-disk text, undefined when absent", () => {
    const store = wired();
    expect(store.readPackLayerText("default", "pm")).toBeUndefined();
    expect(store.readPackRecord("default", "pm")).toBeUndefined();
    store.setPackLayer("default", "pm", CONF("0.55"));
    expect(store.readPackLayerText("default", "pm")).toBe(CONF("0.55"));
  });

  test("setPackLayer without opts.record writes no record", () => {
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"));
    expect(existsSync(recordFile("pm"))).toBe(false);
  });
});
