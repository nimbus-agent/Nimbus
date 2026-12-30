import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { explainConfig } from "../config/config-explain.ts";
import { getLayeredConfig } from "../config/layered-config.ts";
import {
  activePackSuggestedConnectors,
  installPack,
  listPacks,
  packSourceMappings,
  packVisibleAgents,
  previewPack,
  removePack,
} from "./pack-install.ts";
import type { PackLayerStore } from "./pack-layer-store.ts";
import {
  FILE_PATH,
  fileText,
  gate,
  pmWith,
  refusal,
  setupPackInstallTests,
} from "./testing/pack-install.test-helpers.ts";

const fixture = setupPackInstallTests();
const { deps, profile, packDir, layerFile, recordFile, activeFile } = fixture;

describe("listPacks and previewPack", () => {
  test("available holds only the bundled packs not installed; installing pm moves it", async () => {
    const before = listPacks(deps());
    expect(before.profile).toBe(profile());
    expect(before.installed).toEqual([]);
    expect(before.available.map((p) => p.id).join()).toBe("pm,devops,secops,developer,finops");
    await installPack({ id: "pm" }, deps(), gate().gate);
    const after = listPacks(deps());
    expect(after.available.map((p) => p.id)).toEqual(["devops", "secops", "developer", "finops"]);
    expect(after.installed).toEqual([
      {
        id: "pm",
        name: "Product",
        version: "1.1.0",
        source: "bundled",
        updateAvailable: false,
        visibleAgents: ["decisions", "glossary", "catchup"],
        sourceMappings: [{ serviceType: "google_drive:doc", kind: "doc" }],
        roles: ["product"],
        suggestedConnectors: ["slack", "jira", "notion", "google_drive"],
      },
    ]);
  });

  test("available rows carry the bundled manifest's roles and suggestedConnectors", () => {
    const pm = listPacks(deps()).available.find((p) => p.id === "pm");
    expect(pm).toMatchObject({
      roles: ["product"],
      suggestedConnectors: ["slack", "jira", "notion", "google_drive"],
      visibleAgents: ["decisions", "glossary", "catchup"],
    });
  });

  test("an installed row carries its RECORD's roles and suggestions, not the bundled copy's", async () => {
    await installPack({ id: "pm" }, deps(), gate().gate);
    const other = pmWith({ roles: ["other"], suggestedConnectors: ["github"] });
    const row = listPacks(deps({ bundled: new Map([["pm", other]]) })).installed[0];
    expect(row?.roles).toEqual(["product"]);
    expect(row?.suggestedConnectors).toEqual(["slack", "jira", "notion", "google_drive"]);
  });

  test("activePackSuggestedConnectors unions the active packs in active order, first occurrence wins", async () => {
    await installPack(
      {
        fileText: fileText({ id: "a", suggestedConnectors: ["slack", "jira"] }),
        filePath: FILE_PATH,
      },
      deps(),
      gate().gate,
    );
    await installPack(
      {
        fileText: fileText({
          id: "b",
          suggestedConnectors: ["jira", "pagerduty"],
        }),
        filePath: FILE_PATH,
      },
      deps(),
      gate().gate,
    );
    expect(activePackSuggestedConnectors(deps())).toEqual(["slack", "jira", "pagerduty"]);
  });

  test("activePackSuggestedConnectors is [] with no packs; an unreadable record contributes nothing", async () => {
    expect(activePackSuggestedConnectors(deps())).toEqual([]);
    await installPack({ id: "pm" }, deps(), gate().gate);
    unlinkSync(recordFile("pm"));
    expect(activePackSuggestedConnectors(deps())).toEqual([]);
  });

  test("activePackSuggestedConnectors is [] when active.json is unreadable", () => {
    mkdirSync(packDir(), { recursive: true });
    writeFileSync(activeFile(), "[]");
    expect(activePackSuggestedConnectors(deps())).toEqual([]);
  });

  test("packVisibleAgents normalises, dedupes and keeps manifest order", () => {
    expect(
      packVisibleAgents('[agents]\nvisible = ["agents.decisions", "glossary", "decisions"]\n'),
    ).toEqual(["decisions", "glossary"]);
  });

  test("packVisibleAgents is [] for defaults with no [agents] visible, or invalid defaults", () => {
    expect(packVisibleAgents("")).toEqual([]);
    expect(packVisibleAgents("[agents]\nvisible = 3\n")).toEqual([]);
  });

  test("packSourceMappings and the pack.list row carry a pack's added sources", async () => {
    const defaults = '[sources]\nmap = ["readwise:highlight=note"]\n';
    expect(packSourceMappings(defaults)).toEqual([
      { serviceType: "readwise:highlight", kind: "note" },
    ]);
    expect(packSourceMappings("")).toEqual([]);
    const gated = gate();
    await installPack(
      { fileText: fileText({ defaults }), filePath: FILE_PATH },
      deps(),
      gated.gate,
    );
    expect(gated.calls[0]).toBeDefined();
    expect(JSON.stringify(gated.calls[0])).toContain("readwise:highlight as note");
    expect(listPacks(deps()).installed[0]?.sourceMappings).toEqual([
      { serviceType: "readwise:highlight", kind: "note" },
    ]);
  });

  test("listPacks reads visibleAgents from the INSTALLED record, not the bundled copy", async () => {
    await installPack({ id: "pm" }, deps(), gate().gate);
    const other = pmWith({ defaults: '[agents]\nvisible = ["owners"]\n' });
    const r = listPacks(deps({ bundled: new Map([["pm", other]]) }));
    expect(r.installed[0]?.visibleAgents).toEqual(["decisions", "glossary", "catchup"]);
  });

  test("updateAvailable against a newer bundled map", async () => {
    await installPack({ id: "pm" }, deps(), gate().gate);
    const next = pmWith({ version: "1.1.0", description: "Newer." });
    const r = listPacks(deps({ bundled: new Map([["pm", next]]) }));
    expect(r.installed[0]).toMatchObject({ updateAvailable: true, bundledVersion: "1.1.0" });
  });

  test("a local-file pack is listed with source file", async () => {
    await installPack({ fileText: fileText(), filePath: FILE_PATH }, deps(), gate().gate);
    expect(listPacks(deps()).installed[0]).toMatchObject({
      id: "mine",
      source: "file",
      updateAvailable: false,
    });
  });

  test("versionUnknown for a listed pack without a record; the store's skipped passes through", async () => {
    await installPack({ id: "pm" }, deps(), gate().gate);
    unlinkSync(recordFile("pm"));
    writeFileSync(activeFile(), '{"version":1,"packs":["pm","ghost","../x"]}\n');
    const r = listPacks(deps());
    expect(r.installed).toEqual([
      {
        id: "pm",
        name: "Product",
        version: "unknown",
        source: "bundled",
        updateAvailable: true,
        bundledVersion: "1.1.0",
        versionUnknown: true,
        visibleAgents: [],
        sourceMappings: [],
        roles: [],
        suggestedConnectors: [],
      },
      {
        id: "ghost",
        name: "ghost",
        version: "unknown",
        source: "file",
        updateAvailable: false,
        versionUnknown: true,
        visibleAgents: [],
        sourceMappings: [],
        roles: [],
        suggestedConnectors: [],
      },
    ]);
    expect(r.skipped).toEqual([
      { packId: "ghost", reason: "missing" },
      { packId: "#2", reason: "invalid pack id" },
    ]);
  });

  test("an unreadable active.json is reported as listError", () => {
    mkdirSync(packDir(), { recursive: true });
    writeFileSync(activeFile(), "[]");
    const r = listPacks(deps());
    expect(r.listError).toContain("active.json");
    expect(r.installed).toEqual([]);
    // Installed state is unknown, so nothing may be offered as "available".
    expect(r.available).toEqual([]);
  });

  test("previewPack with fileText returns the prompt and never writes", async () => {
    const r = await previewPack({ fileText: fileText(), filePath: FILE_PATH }, deps());
    expect(r.mode).toBe("install");
    expect(r.prompt).toContain("Install role pack Mine (mine)");
    expect(r.prompt).toContain("decisions.min_confidence = 0.5");
    expect(existsSync(join(fixture.dir, "packs"))).toBe(false);
  });

  test("previewPack refuses fileText in production", async () => {
    const err = await refusal(
      previewPack(
        { fileText: fileText(), filePath: FILE_PATH },
        deps({ isProduction: () => true }),
      ),
    );
    expect(err.code).toBe("ERR_PACK_LOCAL_FILE_PRODUCTION");
  });

  test("previewPack of an intact install is already_installed, headed as installed, with the record", async () => {
    const g = gate();
    await installPack({ id: "pm" }, deps(), g.gate);
    const r = await previewPack({ id: "pm" }, deps());
    expect(r.mode).toBe("already_installed");
    expect(r.prompt).toStartWith("Installed: role pack Product (pm) version 1.1.0");
    expect(r.prompt).not.toContain("Install role pack");
    expect(r.prompt).toContain("Config defaults:");
    expect(r.installed).toEqual({
      version: "1.1.0",
      source: "bundled",
      installedAt: "2026-10-24T00:00:00.000Z",
      digest: String(g.calls[0]?.payload["digest"]),
    });
  });

  test("previewPack of a bundled pack not installed has no installed field", async () => {
    const r = await previewPack({ id: "pm" }, deps());
    expect(r.mode).toBe("install");
    expect(r.installed).toBeUndefined();
  });

  test("previewPack { id } of an installed local-file pack renders from its record", async () => {
    const g = gate();
    await installPack({ fileText: fileText(), filePath: FILE_PATH }, deps(), g.gate);
    const r = await previewPack({ id: "mine" }, deps());
    expect(r.mode).toBe("already_installed");
    expect(r.prompt).toStartWith("Installed: role pack Mine (mine) version 1.0.0");
    expect(r.prompt).toContain(`Source: local file ${FILE_PATH}`);
    expect(r.installed).toEqual({
      version: "1.0.0",
      source: `local file ${FILE_PATH}`,
      installedAt: "2026-10-24T00:00:00.000Z",
      digest: String(g.calls[0]?.payload["digest"]),
    });
    unlinkSync(layerFile("mine"));
    const repair = await previewPack({ id: "mine" }, deps());
    expect(repair.mode).toBe("repair");
    expect(repair.prompt).toStartWith("Repair role pack Mine (mine)");
    expect(repair.installed?.version).toBe("1.0.0");
  });

  test("previewPack { id } with neither a bundled pack nor an installed record → ERR_PACK_NOT_FOUND", async () => {
    const err = await refusal(previewPack({ id: "ghost" }, deps()));
    expect(err.code).toBe("ERR_PACK_NOT_FOUND");
    expect(err.detail).toBe('no bundled or installed pack "ghost"');
  });

  test("installPack { id } of an installed local-file pack stays bundled-only", async () => {
    await installPack({ fileText: fileText(), filePath: FILE_PATH }, deps(), gate().gate);
    const g = gate();
    const err = await refusal(installPack({ id: "mine" }, deps(), g.gate));
    expect(err.code).toBe("ERR_PACK_NOT_FOUND");
    expect(err.detail).toBe('no bundled pack "mine"; a local-file pack is installed with --file');
    expect(g.calls).toHaveLength(0);
  });

  test("previewPack shows the update and repair modes", async () => {
    await installPack({ id: "pm" }, deps(), gate().gate);
    const next = pmWith({ version: "1.1.0", description: "Newer." });
    const up = await previewPack({ id: "pm" }, deps({ bundled: new Map([["pm", next]]) }));
    expect(up.mode).toBe("update");
    expect(up.prompt).toContain("This update has no config changes.");
    unlinkSync(layerFile("pm"));
    expect((await previewPack({ id: "pm" }, deps())).mode).toBe("repair");
  });
});

describe("removePack", () => {
  test("restores config explain fleet.enabled to its pre-install layer", async () => {
    writeFileSync(join(fixture.dir, "nimbus.toml"), "[decisions]\nmin_confidence = 0.4\n");
    expect(explainConfig(getLayeredConfig(fixture.dir), "fleet.enabled").entries).toEqual([]);
    await installPack({ id: "pm" }, deps(), gate().gate);
    expect(explainConfig(getLayeredConfig(fixture.dir), "fleet.enabled").entries).toHaveLength(1);
    const r = removePack("pm", deps());
    expect(r.removed).toBe(true);
    expect(r.snapshotVersion).not.toBeNull();
    expect(explainConfig(getLayeredConfig(fixture.dir), "fleet.enabled").entries).toEqual([]);
    expect(existsSync(layerFile("pm"))).toBe(false);
    expect(existsSync(recordFile("pm"))).toBe(false);
  });

  test("an unknown id is removed: false and touches no file", () => {
    expect(removePack("pm", deps())).toEqual({ removed: false, snapshotVersion: null });
    expect(existsSync(join(fixture.dir, "packs"))).toBe(false);
  });

  test("an unreadable active.json → ERR_PACK_STORE_UNREADABLE", async () => {
    await installPack({ id: "pm" }, deps(), gate().gate);
    writeFileSync(activeFile(), "{not json");
    const err = await refusal(Promise.resolve().then(() => removePack("pm", deps())));
    expect(err.code).toBe("ERR_PACK_STORE_UNREADABLE");
    expect(existsSync(layerFile("pm"))).toBe(true);
  });

  test("an invalid id → ERR_PACK_INVALID", async () => {
    const err = await refusal(Promise.resolve().then(() => removePack("../x", deps())));
    expect(err.code).toBe("ERR_PACK_INVALID");
  });

  test("a non-refusal error propagates unchanged", () => {
    const broken: PackLayerStore = {
      ...fixture.store,
      removePackLayer: () => {
        throw new Error("EACCES");
      },
    };
    expect(() => removePack("pm", deps({ store: broken }))).toThrow("EACCES");
  });
});
