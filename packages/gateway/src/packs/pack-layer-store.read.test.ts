import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadNimbusDecisionsFromConfigDir } from "../config/nimbus-toml.ts";
import { PACK_FRAGMENT_MAX_BYTES } from "../config/pack-settable.ts";
import {
  createPackLayerStore,
  PACK_RECORD_MAX_BYTES,
  packSkipLogLines,
} from "./pack-layer-store.ts";
import {
  CONF,
  refusal,
  setupPackLayerStoreTests,
} from "./testing/pack-layer-store.test-helpers.ts";

/** Every string value in `v`, recursively (keys too), so a path check cannot be defeated by escaping. */
function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      collectStrings(x, out);
    }
  }
  return out;
}

const fixture = setupPackLayerStoreTests();
const { profileDir, packFile, activeFile, writeActive, wired } = fixture;

describe("read", () => {
  test("a missing profile dir or active.json gives no packs and no error", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    expect(store.read("default")).toEqual({ layers: [], skipped: [] });
    mkdirSync(profileDir(), { recursive: true });
    expect(store.read("default")).toEqual({ layers: [], skipped: [] });
  });

  test("an invalid profile is a list error", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    const r = store.read("../x");
    expect(r.layers).toEqual([]);
    expect(r.listError).toContain("profile");
  });

  test("a failing fragment's skip reason is its first problem plus a count, capped at 200", () => {
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"));
    const many = "[llm]\nprefer_local = false\n[vault]\nx = 1\n[sync]\ny = 2\n";
    writeFileSync(packFile("pm"), `${CONF("0.55")}${many}`);
    const reason = store.read("default").skipped[0]?.reason ?? "";
    expect(reason.startsWith("refused: ")).toBe(true);
    expect(reason).toMatch(/\(\+\d+ more\)$/);
    expect(reason).not.toContain("; ");
    expect(reason.length).toBeLessThanOrEqual(200);
    // The write side keeps the full list.
    const err = refusal(() => store.setPackLayer("default", "pm2", many));
    expect(err.problems.length).toBeGreaterThanOrEqual(3);

    writeFileSync(packFile("pm"), `${CONF("0.55")}[${"z".repeat(400)}]\nq = 1\n`);
    const long = store.read("default").skipped[0]?.reason ?? "";
    expect(long).toHaveLength(200);
    expect(long.endsWith("…")).toBe(true);
  });

  test("a tampered file is skipped whole", () => {
    const store = wired();
    store.setPackLayer("default", "pm", CONF("0.55"));
    writeFileSync(packFile("pm"), `${CONF("0.55")}[llm]\nprefer_local = false\n`);
    const r = store.read("default");
    expect(r.layers).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]?.packId).toBe("pm");
    expect(r.skipped[0]?.reason).toContain("[llm] prefer_local");
    expect(loadNimbusDecisionsFromConfigDir(fixture.dir).minConfidence).toBe(0.3);
  });

  test("hostile active.json entries never become paths", () => {
    // A sentinel at the path "../../nimbus" would resolve to, as a valid fragment.
    writeFileSync(join(fixture.dir, "nimbus.toml"), CONF("0.95"));
    const store = createPackLayerStore({ configDir: fixture.dir });
    store.setPackLayer("default", "pm", CONF("0.55"));
    writeActive(JSON.stringify({ version: 1, packs: ["../../nimbus", "PM", "pm", "pm", "ghost"] }));
    const r = store.read("default");
    expect(r.layers.map((l) => [l.id, l.path])).toEqual([["pm", packFile("pm")]]);
    // An entry failing the id rule is reported by its position in `packs`, never verbatim.
    expect(r.skipped.map((s) => s.packId)).toEqual(["#0", "#1", "pm", "ghost"]);
    expect(r.skipped[0]?.reason).toBe("invalid pack id");
    expect(r.skipped[1]?.reason).toBe("invalid pack id");
    expect(r.skipped[2]?.reason).toContain("listed twice");
    expect(r.skipped[3]?.reason).toBe("missing");
    expect(r.layers.some((l) => l.text.includes("0.95"))).toBe(false);
  });

  test("an absolute-path or control-character entry is never echoed anywhere", () => {
    const pathEntry = join(fixture.dir, "Users", "alice", "Downloads", "pm.toml");
    const ctrlEntry = "pm\u001b[31mred\u0007";
    const store = createPackLayerStore({ configDir: fixture.dir });
    store.setPackLayer("default", "pm", CONF("0.55"));
    writeActive(JSON.stringify({ version: 1, packs: [pathEntry, "pm", ctrlEntry] }));
    const r = store.read("default");
    expect(r.layers.map((l) => l.id)).toEqual(["pm"]);
    expect(r.skipped).toEqual([
      { packId: "#0", reason: "invalid pack id" },
      { packId: "#2", reason: "invalid pack id" },
    ]);
    const strings = [
      ...collectStrings(r.skipped),
      ...packSkipLogLines({ skippedPacks: r.skipped }),
    ];
    for (const v of strings) {
      expect(v).not.toContain(pathEntry);
      expect(v).not.toContain("alice");
      expect(v).not.toContain(ctrlEntry);
      expect([...v].every((ch) => ch >= " " && ch !== "\u007f")).toBe(true);
    }
  });

  test("malformed active.json applies no packs, and writes refuse", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    store.setPackLayer("default", "pm", CONF("0.55"));
    for (const body of [
      "{not json",
      JSON.stringify({ version: 2, packs: ["pm"] }),
      JSON.stringify({ version: 1, packs: "pm" }),
      JSON.stringify({ version: 1, packs: ["pm", 3] }),
      JSON.stringify(["pm"]),
      "null",
    ]) {
      writeActive(body);
      const r = store.read("default");
      expect(r.layers).toEqual([]);
      expect(r.listError).toBeDefined();
      const setErr = refusal(() => store.setPackLayer("default", "pm", CONF("0.6")));
      expect(setErr.problems).toEqual([r.listError as string]);
      refusal(() => store.removePackLayer("default", "pm"));
      expect(readFileSync(activeFile(), "utf8")).toBe(body);
    }
  });

  test("an unreadable or oversized pack file is skipped", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    writeActive(JSON.stringify({ version: 1, packs: ["pm", "big"] }));
    mkdirSync(packFile("pm"));
    writeFileSync(packFile("big"), `# ${"x".repeat(PACK_FRAGMENT_MAX_BYTES)}\n`);
    const r = store.read("default");
    expect(r.layers).toEqual([]);
    expect(r.skipped.map((s) => s.packId)).toEqual(["pm", "big"]);
    for (const s of r.skipped) expect(s.reason.length).toBeGreaterThan(0);
    expect(r.skipped[1]?.reason).toContain(String(PACK_FRAGMENT_MAX_BYTES));
  });

  test("reasons carry no absolute path", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    writeActive(JSON.stringify({ version: 1, packs: ["pm", "bad", "ghost"] }));
    mkdirSync(packFile("pm"));
    writeFileSync(packFile("bad"), `[fleet]\nenabled = "${fixture.dir}"\n`);
    const r = store.read("default");
    expect(r.skipped).toHaveLength(3);
    for (const s of r.skipped) expect(s.reason).not.toContain(fixture.dir);
    // A directory at active.json (EISDIR).
    rmSync(activeFile());
    mkdirSync(activeFile());
    const listed = store.read("default");
    expect(listed.listError).toBeDefined();
    expect(listed.listError).not.toContain(fixture.dir);
  });
});

describe("packSkipLogLines", () => {
  test("one line per skipped pack plus one for a list error", () => {
    expect(packSkipLogLines({ skippedPacks: [] })).toEqual([]);
    expect(
      packSkipLogLines({
        skippedPacks: [
          { packId: "pm", reason: "missing" },
          { packId: "x", reason: "invalid pack id" },
        ],
        packListError: "active.json is not valid JSON",
      }),
    ).toEqual([
      'config: pack "pm" skipped: missing',
      'config: pack "x" skipped: invalid pack id',
      "config: packs not applied: active.json is not valid JSON",
    ]);
  });
});

describe("read — hand-edited pack files", () => {
  test("control characters in a refused line never reach the skip reason", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    store.setPackLayer("default", "pm", CONF("0.55"));
    writeFileSync(packFile("pm"), "[llm\u001b[31m]\nx\u0007 = 1\n");
    const reason = store.read("default").skipped[0]?.reason ?? "";
    expect(reason.startsWith("refused: ")).toBe(true);
    expect([...reason].every((ch) => ch >= " " && ch !== "\u007f")).toBe(true);
    for (const line of packSkipLogLines({ skippedPacks: store.read("default").skipped })) {
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\u0007");
    }
  });

  test("a directory where a pack file belongs is not a regular file, on every OS", () => {
    const store = createPackLayerStore({ configDir: fixture.dir });
    store.setPackLayer("default", "pm", CONF("0.55"));
    unlinkSync(packFile("pm"));
    mkdirSync(packFile("pm"));
    expect(store.read("default").skipped).toEqual([{ packId: "pm", reason: "not a regular file" }]);
  });
});

describe("reads only regular files", () => {
  const recordAt = (id: string) => join(profileDir(), `${id}.pack.json`);

  test("a directory at the record or layer path reads as absent", () => {
    const store = wired();
    mkdirSync(recordAt("pm"), { recursive: true });
    mkdirSync(packFile("pm"), { recursive: true });
    expect(store.readPackRecord("default", "pm")).toBeUndefined();
    expect(store.readPackLayerText("default", "pm")).toBeUndefined();
  });

  test("an oversized record or layer reads as absent", () => {
    const store = wired();
    mkdirSync(profileDir(), { recursive: true });
    writeFileSync(recordAt("pm"), "x".repeat(PACK_RECORD_MAX_BYTES + 1));
    writeFileSync(packFile("pm"), "x".repeat(PACK_FRAGMENT_MAX_BYTES + 1));
    expect(store.readPackRecord("default", "pm")).toBeUndefined();
    expect(store.readPackLayerText("default", "pm")).toBeUndefined();
  });

  test("a directory as active.json is a list error, not a throw", () => {
    const store = wired();
    mkdirSync(activeFile(), { recursive: true });
    expect(store.read("default").listError).toContain("active.json");
  });

  // A FIFO cannot be made on Windows. On POSIX a plain open of one waits for a writer, so a
  // regression here hangs the run rather than failing an assertion.
  test.skipIf(process.platform === "win32")(
    "a FIFO at the record, layer or active.json path never blocks",
    () => {
      const store = wired();
      mkdirSync(profileDir(), { recursive: true });
      for (const p of [recordAt("pm"), packFile("pm"), activeFile()]) {
        const made = Bun.spawnSync(["mkfifo", p]);
        expect(made.exitCode).toBe(0);
      }
      expect(store.readPackRecord("default", "pm")).toBeUndefined();
      expect(store.readPackLayerText("default", "pm")).toBeUndefined();
      expect(store.read("default").listError).toContain("not a regular file");
    },
  );
});
