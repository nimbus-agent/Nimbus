import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetLayeredConfigForTests, initLayeredConfig } from "../config/layered-config.ts";
import { createPackLayerStore } from "../packs/pack-layer-store.ts";
import { type DiagnosticsRpcContext, dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";
import { makeCtx, makeCtxWithIndex, rmTmp } from "./testing/diagnostics-rpc.test-helpers.ts";

/**
 * Every string value in `v`, recursively (keys too). A `JSON.stringify(x)` containment check is
 * vacuous on Windows: it escapes every backslash, so a Windows path can never match.
 */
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

describe("layered config over IPC", () => {
  test("diag.snapshot configLayers carries a layer's readError", () =>
    withProfileDir({ "nimbus.toml": "schema_version = 1\n" }, "work", async (dir) => {
      mkdirSync(join(dir, "nimbus.work.toml"));
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        const layers = (
          r as { value: { configLayers: { layers: { path: string; readError?: string }[] } } }
        ).value.configLayers.layers;
        expect(layers[1]?.path).toBe("nimbus.work.toml");
        expect(layers[1]?.readError).toEqual(expect.any(String));
      } finally {
        db.close();
      }
    }));

  function withProfileDir(
    files: Record<string, string>,
    profile: string,
    body: (dir: string) => void | Promise<void>,
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-layered-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    initLayeredConfig(dir, { explicitProfile: profile });
    return Promise.resolve(body(dir)).finally(() => {
      forgetLayeredConfigForTests(dir);
      rmTmp(dir);
    });
  }

  test("config.explain returns the profile layer", () =>
    withProfileDir(
      {
        "nimbus.toml": "[decisions]\nmin_confidence = 0.3\n",
        "nimbus.work.toml": "[decisions]\nmin_confidence = 0.6\n",
      },
      "work",
      async (dir) => {
        const r = await dispatchDiagnosticsRpc(
          "config.explain",
          { path: "decisions.min_confidence" },
          makeCtx(dir),
        );
        const v = (r as { value: { entries: { value: string }[]; runningProfile: string } }).value;
        expect(v.entries[0]?.value).toBe("0.6");
        expect(v.runningProfile).toBe("work");
      },
    ));

  test("config.explain agents.visible names an unknown pack agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-visibility-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), "schema_version = 1\n");
      initLayeredConfig(dir, {
        packs: {
          read: () => ({
            layers: [
              {
                id: "pm",
                path: join(dir, "pm.toml"),
                text: '[agents]\nvisible = ["standup", "nosuch"]\n',
              },
            ],
            skipped: [],
          }),
        },
      });
      const r = await dispatchDiagnosticsRpc(
        "config.explain",
        { path: "agents.visible" },
        makeCtx(dir),
      );
      const notes = (r as { value: { notes: string[] } }).value.notes;
      expect(notes).toContain("agent visibility: the agents listed by packs pm");
      expect(notes.some((n) => n.startsWith('unknown agent "nosuch" in pack:pm'))).toBe(true);
    } finally {
      forgetLayeredConfigForTests(dir);
      rmTmp(dir);
    }
  });

  test("config.explain sources returns the resolver's notes", () =>
    withProfileDir(
      { "nimbus.toml": '[sources]\nmap = ["jira:issue=wiki"]\n' },
      "default",
      async (dir) => {
        const r = await dispatchDiagnosticsRpc("config.explain", { path: "sources" }, makeCtx(dir));
        const notes = (r as { value: { notes: string[] } }).value.notes;
        expect(
          notes.some((n) => n.includes("is not a valid list") && n.includes("jira:issue=wiki")),
        ).toBe(true);
      },
    ));

  test("config.explain rejects a non-string path", () =>
    withProfileDir({ "nimbus.toml": "schema_version = 1\n" }, "default", (dir) => {
      expect(() => dispatchDiagnosticsRpc("config.explain", { path: 7 }, makeCtx(dir))).toThrow(
        expect.objectContaining({ rpcCode: -32602 }),
      );
    }));

  type Validation = { ok: boolean; errors: string[]; warnings: string[] };
  async function validate(dir: string): Promise<Validation> {
    const r = await dispatchDiagnosticsRpc("config.validate", null, makeCtx(dir));
    return (r as { value: Validation }).value;
  }

  test("config.validate: a base file with schema_version and an overlay-only profile file (no warning)", () =>
    withProfileDir(
      { "nimbus.toml": "schema_version = 1\n", "nimbus.work.toml": "[llm]\nprefer_local = true\n" },
      "work",
      async (dir) => {
        const v = await validate(dir);
        expect(v.ok).toBe(true);
        expect(v.warnings).toEqual([]);
      },
    ));

  // `schema_version` in nimbus.toml is read by nothing, and the files `nimbus init` and
  // `nimbus config set` write do not carry it. The warning that asked for it ("missing key uses
  // legacy defaults", which do not exist) made `nimbus doctor` exit 1 on every new install.
  test("config.validate does not warn about a config without schema_version", () =>
    withProfileDir(
      { "nimbus.toml": "[llm]\nprefer_local = true\n", "nimbus.work.toml": "[decisions]\n" },
      "work",
      async (dir) => {
        const v = await validate(dir);
        expect(v.ok).toBe(true);
        expect(v.warnings).toEqual([]);
      },
    ));

  test("config.validate: the file `nimbus init` writes for a local model has no warning", () =>
    withProfileDir(
      {
        "nimbus.toml":
          '[llm]\nprefer_local = true\nlocal_model = "qwen3:14b"\n\n[[filesystem.roots]]\npath = "C:/repo"\n',
      },
      "default",
      async (dir) => {
        expect(await validate(dir)).toEqual({ ok: true, errors: [], warnings: [] });
      },
    ));

  test("config.validate reports an unreadable layer as an ERROR naming the file", () =>
    withProfileDir({ "nimbus.toml": "schema_version = 1\n" }, "work", async (dir) => {
      mkdirSync(join(dir, "nimbus.work.toml"));
      const v = await validate(dir);
      expect(v.ok).toBe(false);
      expect(v.errors).toHaveLength(1);
      expect(v.errors[0]).toContain(join(dir, "nimbus.work.toml"));
    }));

  test("config.validate is clean for an active profile with no file", () =>
    withProfileDir({ "nimbus.toml": "schema_version = 1\n" }, "work", async (dir) => {
      const r = await dispatchDiagnosticsRpc("config.validate", null, makeCtx(dir));
      const v = (r as { value: { ok: boolean; warnings: string[] } }).value;
      expect(v.ok).toBe(true);
      expect(v.warnings).toEqual([]);
    }));

  test("diag.snapshot reports active and skipped packs without any path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-packs-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), "schema_version = 1\n");
      const store = createPackLayerStore({ configDir: dir });
      store.setPackLayer("default", "pm", "[decisions]\nmin_confidence = 0.5\n");
      store.setPackLayer("default", "bad", "[fleet]\nretention_days = 9\n");
      writeFileSync(
        join(dir, "packs", "default", "bad.toml"),
        "[fleet]\nretention_days = 9\n[llm]\nprefer_local = false\n",
      );
      initLayeredConfig(dir, { packs: store });
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        const c = (
          r as {
            value: {
              configLayers: {
                activePacks: string[];
                skippedPacks: { packId: string; reason: string }[];
                packListError?: string;
              };
            };
          }
        ).value.configLayers;
        expect(c.activePacks).toEqual(["pm"]);
        const skipped = c.skippedPacks;
        expect(skipped).toHaveLength(1);
        expect(skipped[0]?.packId).toBe("bad");
        expect(c.packListError).toBeUndefined();
        for (const v of collectStrings(c)) expect(v).not.toContain(dir);
        writeFileSync(join(dir, "packs", "default", "active.json"), "{not json");
        const r2 = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        const c2 = (
          r2 as {
            value: {
              configLayers: {
                activePacks: string[];
                skippedPacks: { packId: string; reason: string }[];
                packListError?: string;
              };
            };
          }
        ).value.configLayers;
        expect(typeof c2.packListError).toBe("string");
        for (const v of collectStrings(c2)) expect(v).not.toContain(dir);
        // A hand-edited entry naming an absolute path (a username) or carrying control
        // characters is reported by position only.
        const pathEntry = join(dir, "Users", "alice", "Downloads", "pm.toml");
        const ctrlEntry = "pm\u001b]0;x\u0007";
        writeFileSync(
          join(dir, "packs", "default", "active.json"),
          JSON.stringify({ version: 1, packs: [pathEntry, "pm", ctrlEntry] }),
        );
        const r3 = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        const c3 = (
          r3 as {
            value: { configLayers: { activePacks: string[]; skippedPacks: unknown[] } };
          }
        ).value.configLayers;
        expect(c3.activePacks).toEqual(["pm"]);
        expect(c3.skippedPacks).toEqual([
          { packId: "#0", reason: "invalid pack id" },
          { packId: "#2", reason: "invalid pack id" },
        ]);
        for (const v of collectStrings(c3)) {
          expect(v).not.toContain(dir);
          expect(v).not.toContain("alice");
          expect(v).not.toContain(ctrlEntry);
          expect([...v].every((ch) => ch >= " " && ch !== "\u007f")).toBe(true);
        }
      } finally {
        db.close();
      }
    } finally {
      forgetLayeredConfigForTests(dir);
      rmTmp(dir);
    }
  });

  test("configLayers.droppedFleetJobs carries basenames only", () =>
    withProfileDir({ "nimbus.toml": "schema_version = 1\n" }, "work", async (dir) => {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const abs = join(tmpdir(), "someone-private", "nimbus.ops.toml");
        const withDrops: DiagnosticsRpcContext = {
          ...ctx,
          fleetDroppedJobs: () => [
            {
              name: "nightly",
              layer: { kind: "pack", id: "ops", path: abs },
              reason: `bad job in ${abs}: agent is not eligible`,
            },
          ],
        };
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, withDrops);
        const c = (
          r as {
            value: {
              configLayers: {
                droppedFleetJobs: {
                  name: string | null;
                  layerKind: string;
                  layerId: string;
                  file: string;
                  reason: string;
                }[];
              };
            };
          }
        ).value.configLayers;
        expect(c.droppedFleetJobs).toEqual([
          {
            name: "nightly",
            layerKind: "pack",
            layerId: "ops",
            file: "nimbus.ops.toml",
            reason: "bad job in nimbus.ops.toml: agent is not eligible",
          },
        ]);
        expect(JSON.stringify(c.droppedFleetJobs)).not.toContain("someone-private");
      } finally {
        db.close();
      }
    }));

  test("diag.snapshot carries configLayers", () =>
    withProfileDir({ "nimbus.toml": "schema_version = 1\n" }, "work", async (dir) => {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("diag.snapshot", null, ctx);
        const c = (
          r as {
            value: {
              configLayers: {
                runningProfile: string;
                runningProfileSource: string;
                markerProfile: string;
                layers: { kind: string; path: string; exists: boolean; readError?: string }[];
                activePacks: string[];
              };
            };
          }
        ).value.configLayers;
        expect(c.runningProfile).toBe("work");
        expect(c.runningProfileSource).toBe("argument");
        expect(c.markerProfile).toBe("default");
        // diag.snapshot is LAN-callable and renderer-exposed: basenames only, never a home path.
        expect(c.layers.map((l) => l.path)).toEqual(["nimbus.toml", "nimbus.work.toml"]);
        expect(c.layers.every((l) => l.readError === undefined)).toBe(true);
        expect(c.layers.map((l) => [l.kind, l.exists])).toEqual([
          ["base", true],
          ["profile", false],
        ]);
        expect(c.activePacks).toEqual([]);
      } finally {
        db.close();
      }
    }));
});
