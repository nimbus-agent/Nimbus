import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPackLayerStore } from "../packs/pack-layer-store.ts";
import {
  explainConfig,
  probeSection,
  SECTION_ALIASES,
  sectionIdForPath,
} from "./config-explain.ts";
import { initLayeredConfig, LayeredConfig, resetLayeredConfigsForTests } from "./layered-config.ts";
import { SECTION_LOADERS } from "./section-loaders.ts";

let dir: string;

beforeEach(() => {
  resetLayeredConfigsForTests();
  dir = mkdtempSync(join(tmpdir(), "nimbus-explain-"));
});

afterEach(() => {
  resetLayeredConfigsForTests();
  rmSync(dir, { recursive: true, force: true });
});

function writeBase(text: string): void {
  writeFileSync(join(dir, "nimbus.toml"), text);
}

function writeProfile(name: string, text: string): void {
  writeFileSync(join(dir, `nimbus.${name}.toml`), text);
}

const noEnv = (): string | undefined => undefined;

describe("explainConfig", () => {
  test("names the winning layer and the shadowed value", () => {
    writeBase("[decisions]\nmin_confidence = 0.3\n");
    writeProfile("work", "[decisions]\nmin_confidence = 0.6\n");
    const reader = initLayeredConfig(dir, { explicitProfile: "work" });
    const r = explainConfig(reader, "decisions.min_confidence", noEnv);
    expect(r.runningProfile).toBe("work");
    expect(r.entries).toHaveLength(1);
    const e = r.entries[0];
    expect(e?.value).toBe("0.6");
    expect(e?.source.kind === "layer" && e.source.layer.kind).toBe("profile");
    expect(e?.shadowed[0]?.value).toBe("0.3");
    expect(r.policyMayRestrict).toBe(false);
  });

  test("multi-segment table path", () => {
    writeBase('[connectors.github]\ndepth = "full"\n');
    const r = explainConfig(initLayeredConfig(dir), "connectors.github.depth", noEnv);
    expect(r.entries.map((e) => e.value)).toEqual(['"full"']);
    expect(r.policyMayRestrict).toBe(true);
  });

  test("fleet job by name", () => {
    writeBase('[[fleet.job]]\nname = "a"\nagent = "janitor"\n\n[[fleet.job]]\nname = "b"\n');
    const r = explainConfig(initLayeredConfig(dir), "fleet.job.a", noEnv);
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks?.[0]?.layer.kind).toBe("base");
    expect(r.blocks?.[0]?.entries.map((e) => e.path)).toContain("fleet.job.agent");
  });

  describe("fleet job notes", () => {
    const base = '[[fleet.job]]\nname = "nightly"\nagent = "janitor"\ninterval_seconds = 60\n';
    const stub = '[[fleet.job]]\nname = "nightly"\nenabled = false\n';

    test("explain fleet.job.<name> says what a stub disables", () => {
      writeBase(base);
      writeProfile("work", stub);
      const r = explainConfig(
        initLayeredConfig(dir, { explicitProfile: "work" }),
        "fleet.job.nightly",
        noEnv,
      );
      expect(r.notes).toContain(
        'fleet job "nightly" is disabled (enabled = false); it disables base "base"',
      );
    });

    test("an orphan stub disables nothing", () => {
      writeBase(stub);
      const r = explainConfig(initLayeredConfig(dir), "fleet.job.nightly", noEnv);
      expect(r.notes).toContain(
        'fleet job "nightly" is disabled (enabled = false); it disables nothing',
      );
    });

    test("a replacing job names the layer it replaces", () => {
      writeBase(base);
      writeProfile("work", base.replace("60", "120"));
      const r = explainConfig(
        initLayeredConfig(dir, { explicitProfile: "work" }),
        undefined,
        noEnv,
      );
      expect(r.notes).toContain('fleet job "nightly" from profile "work" replaces base "base"');
    });

    test("a dropped job names its reason", () => {
      writeBase(base);
      const r = explainConfig(initLayeredConfig(dir), "fleet.job", noEnv, {
        fleetJobCheck: () => "agent is not eligible",
      });
      expect(r.notes).toContain('fleet job "nightly" is dropped: agent is not eligible');
    });

    test("explain without a checker still reports syntax drops", () => {
      writeBase('[[fleet.job]]\nname = "bad"\nagent = "janitor"\n');
      const r = explainConfig(initLayeredConfig(dir), undefined, noEnv);
      expect(r.notes.some((n) => n.startsWith('fleet job "bad" is dropped: '))).toBe(true);
    });

    test("another job's notes are not shown for fleet.job.<name>", () => {
      writeBase(`${base}\n${stub.replace("nightly", "other")}`);
      const r = explainConfig(initLayeredConfig(dir), "fleet.job.nightly", noEnv);
      expect(r.notes.some((n) => n.includes('"other"'))).toBe(false);
    });
  });

  test("env override is the top source", () => {
    writeBase("[lan]\nport = 7475\n");
    const env = (k: string) => (k === "NIMBUS_LAN_PORT" ? "9999" : undefined);
    const r = explainConfig(initLayeredConfig(dir), "lan.port", env);
    const e = r.entries[0];
    expect(e?.source).toEqual({ kind: "env", envVar: "NIMBUS_LAN_PORT" });
    expect(e?.value).toBe("9999");
    expect(e?.shadowed[0]?.value).toBe("7475");
  });

  test("ignored env value is not a source", () => {
    writeBase("[updater]\nenabled = true\n");
    const env = (k: string) => (k === "NIMBUS_UPDATER_DISABLE" ? "0" : undefined);
    const r = explainConfig(initLayeredConfig(dir), "updater.enabled", env);
    expect(r.entries[0]?.source.kind).toBe("layer");
    expect(r.notes).toContain(
      'NIMBUS_UPDATER_DISABLE is set to "0" but does not override this value',
    );
  });

  test("policy flag", () => {
    writeBase("[decisions]\nmin_confidence = 0.3\n");
    const reader = initLayeredConfig(dir);
    for (const p of [
      "audit.tool_call_log_retention_days",
      "fleet.retention_days",
      "code_execution.enabled",
      "computer_use.enabled",
      "tool_generation.enabled",
      "multimodal.enabled",
      "fleet.enabled",
      "mcp_sink.enabled",
      'hitl.quorum."x".approvers',
      "hitl.quorum.y.approvers",
      "connectors.github.depth",
    ]) {
      expect(explainConfig(reader, p, noEnv).policyMayRestrict).toBe(true);
    }
    expect(explainConfig(reader, "decisions.min_confidence", noEnv).policyMayRestrict).toBe(false);
  });

  test("no path lists a repeated key once, last value winning", () => {
    writeBase("[a]\nb = 1\nb = 2\n");
    const r = explainConfig(initLayeredConfig(dir), undefined, noEnv);
    const hits = r.entries.filter((e) => e.path === "a.b");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.value).toBe("2");
    expect(hits[0]?.shadowed[0]?.value).toBe("1");
    expect(hits[0]?.shadowed[0]?.source).toEqual(hits[0]?.source);
  });

  test("ignored env value with no file value still notes", () => {
    writeBase("[a]\nb = 1\n");
    const env = (k: string) => (k === "NIMBUS_UPDATER_DISABLE" ? "0" : undefined);
    const r = explainConfig(initLayeredConfig(dir), "updater.enabled", env);
    expect(r.entries).toHaveLength(0);
    expect(r.notes).toContain(
      'NIMBUS_UPDATER_DISABLE is set to "0" but does not override this value',
    );
  });

  test("quoted sub-table path", () => {
    writeBase('[hitl.quorum."slack.post_message"]\napprovers = 2\n');
    const reader = initLayeredConfig(dir);
    for (const p of [
      'hitl.quorum."slack.post_message".approvers',
      "hitl.quorum.slack.post_message.approvers",
    ]) {
      const r = explainConfig(reader, p, noEnv);
      expect(r.entries.map((e) => e.value)).toEqual(["2"]);
    }
  });

  test("root key matches a one-segment path", () => {
    writeBase('profile_note = "x"\n[a]\nb = 1\n');
    const r = explainConfig(initLayeredConfig(dir), "profile_note", noEnv);
    expect(r.entries.map((e) => e.value)).toEqual(['"x"']);
  });

  test("no path lists blocks", () => {
    writeBase('[a]\nb = 1\n[[filesystem.roots]]\npath = "/x"\n[[filesystem.roots]]\npath = "/y"\n');
    const r = explainConfig(initLayeredConfig(dir), undefined, noEnv);
    expect(r.blocks).toHaveLength(2);
    expect(r.entries.map((e) => e.path)).toContain("a.b");
    const only = explainConfig(initLayeredConfig(dir), "filesystem.roots", noEnv);
    expect(only.blocks).toHaveLength(2);
  });

  test("marker differs note", () => {
    writeProfile("work", "[a]\nb = 1\n");
    writeProfile("home", "[a]\nb = 2\n");
    writeFileSync(join(dir, ".nimbus-profile"), "work\n");
    const reader = initLayeredConfig(dir);
    writeFileSync(join(dir, ".nimbus-profile"), "home\n");
    const r = explainConfig(reader, "a.b", noEnv);
    expect(r.runningProfile).toBe("work");
    expect(r.markerProfile).toBe("home");
    expect(r.notes).toContain('profile switched to "home" on disk; restart the gateway to apply');
    expect(r.runningProfileSource).toBe("marker");
  });

  test("no restart note when the running profile came from NIMBUS_PROFILE or an argument", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "home\n");
    for (const source of ["env", "argument"] as const) {
      const reader = new LayeredConfig({ configDir: dir, profile: { name: "work", source } });
      const r = explainConfig(reader, "a.b", noEnv);
      expect(r.runningProfileSource).toBe(source);
      expect(r.markerProfile).toBe("home");
      expect(r.notes.some((n) => n.includes("restart"))).toBe(false);
    }
  });

  test("a default-sourced profile with a marker written since boot gets the restart note", () => {
    const reader = new LayeredConfig({
      configDir: dir,
      profile: { name: "default", source: "default" },
    });
    writeFileSync(join(dir, ".nimbus-profile"), "home\n");
    const r = explainConfig(reader, "a.b", noEnv);
    expect(r.notes).toContain('profile switched to "home" on disk; restart the gateway to apply');
  });

  test("glossary.synonyms.<x> reads the glossary manual loader's glossary.terms fallback", () => {
    expect(sectionIdForPath("glossary.synonyms.foo")).toBe("glossary.terms");
    expect(sectionIdForPath("glossary.terms.foo")).toBe("glossary.terms");
    expect(sectionIdForPath("glossary.enabled")).toBe("glossary");
    writeBase('[glossary.synonyms]\nfoo = "bar"\n');
    const reader = initLayeredConfig(dir);
    reader.recordSectionFallback("glossary.terms", "manual glossary rejected");
    const r = explainConfig(reader, "glossary.synonyms.foo", noEnv);
    expect(r.sectionFallback).toBe("manual glossary rejected");
  });

  test("an env value the loader ignores, on a path no file sets, is a note and not an entry", () => {
    const env = (k: string): string | undefined => (k === "NIMBUS_LAN_PORT" ? "abc" : undefined);
    const r = explainConfig(initLayeredConfig(dir), "lan.port", env);
    expect(r.entries).toHaveLength(0);
    expect(r.notes).toContain('NIMBUS_LAN_PORT is set to "abc" but does not override this value');
  });

  test("an env override on a path no file sets is the only source", () => {
    const env = (k: string): string | undefined => (k === "NIMBUS_LAN_PORT" ? "9999" : undefined);
    const r = explainConfig(initLayeredConfig(dir), "lan.port", env);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]?.source).toEqual({ kind: "env", envVar: "NIMBUS_LAN_PORT" });
    expect(r.entries[0]?.shadowed).toEqual([]);
  });

  test("the openapi section loader reads an empty config dir", () => {
    expect(SECTION_LOADERS["openapi"]?.(dir)).toBeDefined();
  });

  test("a quoted header beats its unquoted twin for a quoted path", () => {
    writeBase('[a."b.c"]\nk = 1\n[a.b.c]\nk = 2\n');
    const reader = initLayeredConfig(dir);
    expect(explainConfig(reader, 'a."b.c".k', noEnv).entries[0]?.value).toBe("1");
    expect(explainConfig(reader, "a.b.c.k", noEnv).entries[0]?.value).toBe("2");
  });

  test("unknown path note", () => {
    writeBase("[a]\nb = 1\n");
    const r = explainConfig(initLayeredConfig(dir), "a.zzz", noEnv);
    expect(r.entries).toHaveLength(0);
    expect(r.notes).toContain("no layer sets a.zzz; the code default applies");
  });
});

describe("pack notes", () => {
  test("a skipped pack and a list error are noted with and without a path", () => {
    const store = createPackLayerStore({ configDir: dir });
    store.setPackLayer("default", "pm", "[decisions]\nmin_confidence = 0.5\n");
    writeFileSync(
      join(dir, "packs", "default", "pm.toml"),
      "[decisions]\nmin_confidence = 0.5\n[llm]\nprefer_local = false\n",
    );
    const reader = initLayeredConfig(dir, { packs: store });
    for (const p of [undefined, "decisions.min_confidence"]) {
      const r = explainConfig(reader, p, noEnv);
      expect(r.notes.some((n) => n.startsWith('pack "pm" skipped: ') && n.includes("[llm]"))).toBe(
        true,
      );
    }
    writeFileSync(join(dir, "packs", "default", "active.json"), "{not json");
    for (const p of [undefined, "decisions.min_confidence"]) {
      const r = explainConfig(reader, p, noEnv);
      const note = r.notes.find((n) => n.startsWith('packs for profile "default" not applied: '));
      expect(note).toBeDefined();
      expect(note).not.toContain(dir);
    }
  });
});

describe("agent visibility notes", () => {
  const lines = ["agent visibility: all agents", 'agent "standup" is hidden by base:base'];

  test("agents paths append the visibility notes", () => {
    writeBase('[agents]\nhide = ["standup"]\n');
    const reader = initLayeredConfig(dir);
    for (const p of ["agents", "agents.hide", "agents.visible"]) {
      let calls = 0;
      const r = explainConfig(reader, p, noEnv, {
        agentVisibilityNotes: () => {
          calls += 1;
          return lines;
        },
      });
      expect(calls).toBe(1);
      expect(r.notes.slice(-lines.length)).toEqual(lines);
    }
  });

  test("other paths do not call agentVisibilityNotes", () => {
    writeBase('[fleet]\nenabled = true\n[agents]\nhide = ["standup"]\n');
    const reader = initLayeredConfig(dir);
    const agentVisibilityNotes = (): readonly string[] => {
      throw new Error("agentVisibilityNotes must not be called");
    };
    for (const p of ["fleet.enabled", "agentsx", undefined]) {
      const r = explainConfig(reader, p, noEnv, { agentVisibilityNotes });
      expect(r.notes.some((n) => n.startsWith("agent visibility"))).toBe(false);
    }
  });

  test("a quoted agents path still gets the notes", () => {
    writeBase('[agents]\nvisible = ["standup"]\n');
    const r = explainConfig(initLayeredConfig(dir), '"agents".visible', noEnv, {
      agentVisibilityNotes: () => lines,
    });
    expect(r.notes.slice(-lines.length)).toEqual(lines);
  });
});

describe("source mapping notes", () => {
  test("sources paths get the notes, other paths do not call the hook", () => {
    writeBase('[sources]\nmap = ["a:b=note"]\n[fleet]\nenabled = true\n');
    const reader = initLayeredConfig(dir);
    for (const p of ["sources", "sources.map", "sources.exclude"]) {
      const r = explainConfig(reader, p, noEnv, { sourceMappingNotes: () => ["x"] });
      expect(r.notes).toContain("x");
    }
    const sourceMappingNotes = (): readonly string[] => {
      throw new Error("must not be called");
    };
    for (const p of ["fleet.enabled", "sourcesx", undefined]) {
      expect(() => explainConfig(reader, p, noEnv, { sourceMappingNotes })).not.toThrow();
    }
  });
});

describe("section fallbacks", () => {
  test("fallback is reported right after an edit", () => {
    const reader = initLayeredConfig(dir);
    writeBase("[audit]\ntool_call_log_retention_days = 99999\n");
    const r = explainConfig(reader, "audit.tool_call_log_retention_days", noEnv);
    expect(r.sectionFallback).toBeDefined();
    expect(r.sectionFallback).toContain("36500");
  });

  test("an out-of-range [briefing] interval is reported as a fallback", () => {
    writeBase("[briefing]\nsnapshot_interval_minutes = 1\n");
    const r = explainConfig(initLayeredConfig(dir), "briefing.snapshot_interval_minutes", noEnv);
    expect(r.sectionFallback).toContain("snapshot_interval_minutes");
  });

  test("an out-of-range [flags] stale_after_days is reported as a fallback", () => {
    writeBase("[flags]\nstale_after_days = 0\n");
    const r = explainConfig(initLayeredConfig(dir), "flags.stale_after_days", noEnv);
    expect(r.sectionFallback).toContain("stale_after_days");
  });

  test("an out-of-range [index] history_retention_days is reported as a fallback", () => {
    writeBase("[index]\nhistory_retention_days = 1\n");
    const r = explainConfig(initLayeredConfig(dir), "index.history_retention_days", noEnv);
    expect(r.sectionFallback).toContain("history_retention_days");
  });

  test("an out-of-range [incident] retention_days and lookback_days are reported as fallbacks", () => {
    writeBase("[incident]\nretention_days = 1\n");
    expect(
      explainConfig(initLayeredConfig(dir), "incident.retention_days", noEnv).sectionFallback,
    ).toContain("retention_days");
    writeBase("[incident]\nlookback_days = 0\n");
    expect(
      explainConfig(initLayeredConfig(dir), "incident.lookback_days", noEnv).sectionFallback,
    ).toContain("lookback_days");
  });

  test("a loader that throws is reported as refused", () => {
    writeBase('[notifications]\ncontent = "bogus"\n');
    const r = explainConfig(initLayeredConfig(dir), "notifications.content", noEnv);
    expect(r.sectionFallback?.startsWith("refused: ")).toBe(true);
  });

  test("a clean section reports no fallback", () => {
    writeBase("[audit]\ntool_call_log_retention_days = 30\n");
    const r = explainConfig(initLayeredConfig(dir), "audit.tool_call_log_retention_days", noEnv);
    expect(r.sectionFallback).toBeUndefined();
    expect(probeSection(initLayeredConfig(dir), "audit")).toBeUndefined();
  });

  test("SECTION_LOADERS has a key for every section id a loader records a fallback under", () => {
    // Recursive: a split loader (`nimbus-toml/`, `fleet-toml/`) keeps its modules one folder down.
    const entries = readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })
      .map((f) => f.replaceAll("\\", "/"))
      .filter((f) => f.endsWith(".ts") && !/\.(?:test|test-helpers)\.ts$/.test(f));
    for (const folder of ["nimbus-toml/", "fleet-toml/"]) {
      expect(
        entries.some((f) => f.startsWith(folder)),
        folder,
      ).toBe(true);
    }
    const sources = [
      ...entries.map((f) => join(import.meta.dir, f)),
      join(import.meta.dir, "..", "multimodal", "multimodal-config.ts"),
    ];
    const idRes = [
      /sectionFallbackSink\(\s*[\w.]+,\s*"([^"]+)"/g,
      /recordSectionFallback\(\s*"([^"]+)"/g,
      /loadTomlSectionFromConfig(?:<[^>]+>)?\(\s*[\w.]+,\s*"([^"]+)"/g,
    ];
    const ids = new Set<string>();
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      for (const re of idRes) for (const m of text.matchAll(re)) ids.add(m[1] as string);
    }
    // Guard against a regex that silently matches nothing.
    expect(ids.has("audit")).toBe(true);
    expect(ids.has("hitl.quorum")).toBe(true);
    expect(ids.has("fleet")).toBe(true);
    expect(ids.has("glossary.terms")).toBe(true);
    const missing = [...ids].filter((id) => !(id in SECTION_LOADERS));
    expect(missing).toEqual([]);
    // An alias may only point at a real loader id.
    for (const target of Object.values(SECTION_ALIASES))
      expect(target in SECTION_LOADERS).toBe(true);
  });
});
