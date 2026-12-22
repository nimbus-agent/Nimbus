import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  DEFAULT_NIMBUS_LLM_TOML,
  loadNimbusLlmFromConfigDir,
  loadNimbusVoiceFromConfigDir,
  parseNimbusTomlLlmSection,
  parseNimbusTomlVoiceSection,
} from "./nimbus-toml.ts";
import { makeTmpDir, writeToml } from "./testing/nimbus-toml.test-helpers.ts";

// ---------------------------------------------------------------------------
// loadNimbusLlmFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusLlmFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[llm]\nmax_agent_depth = 7\n");
    const result = loadNimbusLlmFromConfigDir(dir);
    expect(result.maxAgentDepth).toBe(7);
  });

  test("defaults-merged load exposes an empty route map, not undefined", () => {
    writeToml(dir, `[llm]\nlocal_model = "llama3.2"\n`);
    const cfg = loadNimbusLlmFromConfigDir(dir);
    expect(cfg.localRoutes.size).toBe(0);
    expect(cfg.routePriority).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// parseNimbusTomlLlmSection — [llm.local.<name>] sub-tables + route_priority
// ---------------------------------------------------------------------------

describe("parseNimbusTomlLlmSection — [llm.local.<name>] and route_priority", () => {
  test("parses [llm.local.<name>] sub-tables", () => {
    const toml = `
[llm]
prefer_local = true

[llm.local.qwen3]
runtime = "ollama"
model = "qwen3:8b"

[llm.local.gemma]
runtime = "ollama"
model = "gemma3:12b"
`;
    const cfg = parseNimbusTomlLlmSection(toml);
    expect([...(cfg.localRoutes ?? new Map()).keys()].sort()).toEqual(["gemma", "qwen3"]);
    expect(cfg.localRoutes?.get("qwen3")?.model).toBe("qwen3:8b");
  });

  test("legacy local_model still parses and defines no sub-table route", () => {
    const cfg = parseNimbusTomlLlmSection(`[llm]\nlocal_model = "llama3.2"\n`);
    expect(cfg.localModel).toBe("llama3.2");
    // Partial<>: absent, not an empty map. assemble.ts synthesises the route (Task 9).
    expect(cfg.localRoutes).toBeUndefined();
  });

  test("route_priority with a model name containing slashes round-trips", () => {
    const cfg = parseNimbusTomlLlmSection(`[llm]\nroute_priority = ["ollama/hf.co/user/model"]\n`);
    expect(cfg.routePriority).toEqual(["ollama/hf.co/user/model"]);
  });

  test("both llamacpp sub-tables are parsed; collision is Task 9's to catch", () => {
    // The collision check moved to assemble.ts with the rest of validation. Compare
    // RESOLVED base URLs there: two routes that both OMIT base_url resolve to the
    // same default and collide, which a raw-string comparison would miss entirely.
    const toml = `
[llm.local.a]
runtime = "llamacpp"
model = "a.gguf"

[llm.local.b]
runtime = "llamacpp"
model = "b.gguf"
`;
    const cfg = parseNimbusTomlLlmSection(toml);
    expect([...(cfg.localRoutes ?? new Map()).keys()].sort()).toEqual(["a", "b"]);
    expect(cfg.localRoutes?.get("a")?.baseUrl).toBeUndefined();
  });

  // Superseded (per the task-8 brief banner): a malformed route_priority entry and a
  // base_url collision do NOT throw here. `loadTomlSection`'s bare catch (nimbus-toml.ts
  // ~line 23) swallows any throw from this parser and reverts the WHOLE [llm] section to
  // DEFAULT_NIMBUS_LLM_TOML — including enforce_air_gap, whose default is false. A typo
  // in one route_priority entry would then silently disable air-gap. Validation (resolving
  // route refs, catching base_url collisions) moves to assemble.ts (Task 9), which can log
  // the offending entry and drop only that entry.
  test("route_priority entries are collected verbatim, without validation", () => {
    const cfg = parseNimbusTomlLlmSection(`[llm]\nroute_priority = ["ollama", "ollama/qwen3"]\n`);
    expect(cfg.routePriority).toEqual(["ollama", "ollama/qwen3"]);
  });

  test("a non-array route_priority is swallowed without discarding the section", () => {
    // Same hazard as the malformed-sub-table test below, one key over: `parseStringArray`
    // THROWS on a non-bracket-delimited value. Unguarded, that throw would escape
    // `parseNimbusTomlLlmSection` into `loadTomlSection`'s bare catch and revert the
    // WHOLE [llm] section to DEFAULT_NIMBUS_LLM_TOML — including enforce_air_gap, whose
    // default is false. Assert the SECURITY-relevant key specifically survives, not
    // merely that "some key" survived.
    const cfg = parseNimbusTomlLlmSection(
      `[llm]\nenforce_air_gap = true\nroute_priority = "ollama"\n`,
    );
    expect(cfg.enforceAirGap).toBe(true); // the security-relevant key SURVIVES
    expect(cfg.routePriority).toBeUndefined();
  });

  test("a malformed sub-table is skipped without discarding the section", () => {
    // Mirrors the [ownership]/[hitl.quorum] precedent: one bad block must not
    // zero the section. Assert the SECURITY-relevant key specifically survives,
    // not merely that "some key" survived.
    const cfg = parseNimbusTomlLlmSection(
      `[llm]\nenforce_air_gap = true\n\n[llm.local.]\nmodel = "x"\n`,
    );
    expect(cfg.enforceAirGap).toBe(true); // the security-relevant key SURVIVES
    // The malformed block never yields a route, so localRoutes stays unset here
    // (Partial<>: no non-empty map to attach) — fall back to empty before checking
    // membership, same as the other tests in this block.
    expect((cfg.localRoutes ?? new Map()).has("")).toBe(false);
  });

  test("an unterminated sub-table header ends the previous route, never mutates it", () => {
    // `isTableHeader` requires BOTH brackets, so `[llm.local.bad` was not recognised as a
    // header at all and `currentId` stayed on `good` — every key under the malformed header
    // was written into `good`'s bucket. The result was not a dropped route but a SILENTLY
    // WRONG one: `good` came back carrying `bad`'s runtime and model, so the user got a
    // route they never configured under a name they did configure.
    const cfg = parseNimbusTomlLlmSection(
      `[llm]
enforce_air_gap = true

[llm.local.good]
runtime = "ollama"
model = "qwen3:8b"

[llm.local.bad
runtime = "llamacpp"
model = "evil.gguf"
`,
    );
    expect(cfg.enforceAirGap).toBe(true);
    // `good` keeps EXACTLY what its own block declared.
    expect(cfg.localRoutes?.get("good")).toEqual({ runtime: "ollama", model: "qwen3:8b" });
    // and the malformed block yields no route of its own.
    expect([...(cfg.localRoutes ?? new Map()).keys()]).toEqual(["good"]);
  });

  test("a header-like line with no id resets the block rather than extending the previous one", () => {
    const cfg = parseNimbusTomlLlmSection(
      `[llm.local.good]
runtime = "ollama"
model = "qwen3:8b"

[llm.local.]
model = "hijacked"
`,
    );
    expect(cfg.localRoutes?.get("good")).toEqual({ runtime: "ollama", model: "qwen3:8b" });
  });
});

// ---------------------------------------------------------------------------
// loadNimbusVoiceFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusVoiceFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[voice]\nenabled = true\n");
    const result = loadNimbusVoiceFromConfigDir(dir);
    expect(result.enabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: parseBool undefined arms in various section parsers
// (hitting the else-branch of "if (b !== undefined)")
// ---------------------------------------------------------------------------

describe("parseBool undefined arm — LLM section", () => {
  test("prefer_local with malformed value is ignored", () => {
    // parseBool("notabool") → undefined → if (b !== undefined) is false
    const result = parseNimbusTomlLlmSection("[llm]\nprefer_local = notabool\n");
    expect(result.preferLocal).toBeUndefined();
  });

  test("enforce_air_gap with malformed value is ignored", () => {
    const result = parseNimbusTomlLlmSection("[llm]\nenforce_air_gap = maybe\n");
    expect(result.enforceAirGap).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: voice enabled = invalid (parseBool returns undefined)
// ---------------------------------------------------------------------------

describe("parseNimbusTomlVoiceSection — enabled with invalid value", () => {
  test("enabled = invalid is ignored", () => {
    const result = parseNimbusTomlVoiceSection("[voice]\nenabled = notabool\n");
    expect(result.enabled).toBeUndefined();
  });
});

describe("parseNimbusTomlLlmSection — [llm.remote.<vendor>]", () => {
  test("parses a vendor table, defaulting enabled to false", () => {
    // DEFAULT-OFF is the property the whole slice rests on: an entry that merely EXISTS, with a
    // model and (elsewhere) a key present, must still not be enabled.
    const cfg = parseNimbusTomlLlmSection(`
[llm]
prefer_local = true

[llm.remote.anthropic]
model = "claude-sonnet-4-6"
`);
    expect(cfg.remoteVendors?.get("anthropic")).toEqual({
      enabled: false,
      model: "claude-sonnet-4-6",
    });
  });

  test("enabled = true is honoured, and base_url is optional", () => {
    const cfg = parseNimbusTomlLlmSection(`
[llm]

[llm.remote.openai]
enabled = true
model = "gpt-5"
base_url = "https://proxy.internal"
`);
    expect(cfg.remoteVendors?.get("openai")).toEqual({
      enabled: true,
      model: "gpt-5",
      baseUrl: "https://proxy.internal",
    });
  });

  test("several vendors coexist and do not bleed into each other", () => {
    const cfg = parseNimbusTomlLlmSection(`
[llm]

[llm.remote.anthropic]
enabled = true
model = "claude-sonnet-4-6"

[llm.remote.gemini]
model = "gemini-2.5-pro"
`);
    expect(cfg.remoteVendors?.get("anthropic")?.enabled).toBe(true);
    expect(cfg.remoteVendors?.get("gemini")?.enabled).toBe(false);
    expect(cfg.remoteVendors?.get("gemini")?.model).toBe("gemini-2.5-pro");
  });

  test("a malformed header ends the previous vendor rather than leaking into it", () => {
    // The bug the shared collector's header-reset exists to prevent, asserted on the REMOTE side
    // too: without it `anthropic` would silently acquire xai's model.
    const cfg = parseNimbusTomlLlmSection(`
[llm]

[llm.remote.anthropic]
model = "claude-sonnet-4-6"

[llm.remote.xai
model = "grok-4"
`);
    expect(cfg.remoteVendors?.get("anthropic")?.model).toBe("claude-sonnet-4-6");
    expect(cfg.remoteVendors?.has("xai")).toBe(false);
  });

  test("a vendor with no model is dropped, and enforce_air_gap SURVIVES", () => {
    // The parser NEVER throws: a structurally unusable entry is dropped here and warned about by
    // name in assemble.ts. If this threw, `loadTomlSection`'s bare catch would revert the whole
    // section and take `enforce_air_gap` back to its `false` default with it.
    const cfg = parseNimbusTomlLlmSection(`
[llm]
enforce_air_gap = true

[llm.remote.anthropic]
enabled = true
`);
    // It was the only vendor table, so dropping it leaves the key entirely unset — the
    // `Partial<>` contract, not an empty map. `?.has()` would yield `undefined` here, so assert
    // the absence directly rather than comparing it to `false`.
    expect(cfg.remoteVendors).toBeUndefined();
    expect(cfg.enforceAirGap).toBe(true);
  });

  test("no [llm.remote.*] tables leaves the key ABSENT, matching localRoutes", () => {
    // Partial<>: absent, not an empty map -- the same contract `localRoutes` follows, so
    // `assemble.ts` can tell "no tables" from "tables that all dropped". The empty Map lives on
    // DEFAULT_NIMBUS_LLM_TOML, not here.
    expect(parseNimbusTomlLlmSection(`[llm]\nprefer_local = true\n`).remoteVendors).toBeUndefined();
    expect(DEFAULT_NIMBUS_LLM_TOML.remoteVendors.size).toBe(0);
  });
});
