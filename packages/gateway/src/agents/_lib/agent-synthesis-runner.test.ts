// packages/gateway/src/agents/_lib/agent-synthesis-runner.test.ts
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildAgentSynthesisRunner,
  LOCAL_ONLY_SYNTHESIS_METHODS,
} from "./agent-synthesis-runner.ts";
import type { SynthesisRouter } from "./synthesis-llm.ts";

/**
 * A REAL `nimbus.toml`, written to a fresh temp directory, pinning `[agents] synthesis` to `mode`
 * — not `parseNimbusAgentsToml` called directly on an in-memory string. The whole point of this
 * file is to exercise the profile-resolved load path `buildAgentSynthesisRunner` actually calls
 * in production (`loadNimbusAgentsFromConfigDir`, `config/nimbus-toml.ts`) — the layered
 * read + section-parse path over a real file on disk — which no other test in the tree does: `nimbus-toml-agents.test.ts` covers only
 * the string-parse layer, and `dispatchers.test.ts:344`'s only `[agents]`-relevant case passes no
 * `configDir` at all, so it exercises `DEFAULT_NIMBUS_AGENTS_TOML`, never a file on disk.
 */
function writeAgentsConfigDir(mode: "off" | "local" | "allow-remote"): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-agent-synth-cfg-"));
  writeFileSync(join(dir, "nimbus.toml"), `[agents]\nsynthesis = "${mode}"\n`, "utf8");
  return dir;
}

/**
 * Never invoked in this file — `buildAgentSynthesisRunner` only needs a non-`undefined` router to
 * get past its own `deps.router === undefined` short-circuit and actually consult config. Whether
 * the returned runner is `undefined` or not is decided by `[agents] synthesis` alone here.
 */
const fakeRouter: SynthesisRouter = {
  resolveForSynthesis: async () => undefined,
  generateMarkdown: async () => "",
};

describe("buildAgentSynthesisRunner over a REAL nimbus.toml (loadNimbusAgentsFromConfigDir)", () => {
  test('synthesis = "off" yields no runner — the only user-facing opt-out from a now-default-on behaviour', () => {
    const configDir = writeAgentsConfigDir("off");
    const db = new Database(":memory:");
    const runner = buildAgentSynthesisRunner({
      configDir,
      db,
      router: fakeRouter,
      method: "agents.expert",
    });
    expect(runner).toBeUndefined();
  });

  test('synthesis = "local" yields a runner', () => {
    const configDir = writeAgentsConfigDir("local");
    const db = new Database(":memory:");
    const runner = buildAgentSynthesisRunner({
      configDir,
      db,
      router: fakeRouter,
      method: "agents.expert",
    });
    expect(runner).toBeDefined();
  });

  test('synthesis = "allow-remote" yields a runner', () => {
    const configDir = writeAgentsConfigDir("allow-remote");
    const db = new Database(":memory:");
    const runner = buildAgentSynthesisRunner({
      configDir,
      db,
      router: fakeRouter,
      method: "agents.expert",
    });
    expect(runner).toBeDefined();
  });

  test("no router at all yields no runner, regardless of synthesis mode", () => {
    const configDir = writeAgentsConfigDir("local");
    const db = new Database(":memory:");
    const runner = buildAgentSynthesisRunner({
      configDir,
      db,
      router: undefined,
      method: "agents.expert",
    });
    expect(runner).toBeUndefined();
  });

  test("[agents] synthesis is read from the PROFILE toml, not nimbus.toml, and the runner carries the PROFILE's persona", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-agents-profile-"));
    writeFileSync(join(dir, "nimbus.toml"), `[agents]\nsynthesis = "off"\n`, "utf8");
    // The persona values below exist ONLY in the profile file, never in nimbus.toml — so
    // asserting them on the returned runner pins BOTH claims at once: the config read is
    // profile-resolved (not base-file), and `buildAgentSynthesisRunner` actually wires the
    // resolved persona onto the runner it returns, which no other test in this diff exercises
    // (every test in `synthesize.persona.test.ts` injects its own hand-built runner instead of
    // going through this factory).
    writeFileSync(
      join(dir, "nimbus.work.toml"),
      `[agents]\nsynthesis = "local"\n\n[persona]\ntone = "terse"\nvoice = "opinionated"\n`,
      "utf8",
    );
    process.env["NIMBUS_PROFILE"] = "work";
    try {
      const runner = buildAgentSynthesisRunner({
        configDir: dir,
        db: new Database(":memory:"),
        router: fakeRouter,
        method: "agents.why",
      });
      // "off" would yield undefined; "local" from the profile file yields a runner.
      expect(runner).not.toBeUndefined();
      expect(runner?.persona).toEqual({ tone: "terse", voice: "opinionated" });
    } finally {
      delete process.env["NIMBUS_PROFILE"];
    }
  });
});

describe("LOCAL_ONLY_SYNTHESIS_METHODS", () => {
  const remote = { providerId: "remote", modelName: "gpt-4o", isLocal: false } as const;
  const calls: string[] = [];
  const remoteRouter: SynthesisRouter = {
    resolveForSynthesis: async () => remote,
    generateMarkdown: async (_prompt, _provider, method = "") => {
      calls.push(method);
      return "rewritten";
    },
  };

  test("under allow-remote, agents.security never reaches a remote provider; agents.excellence may", async () => {
    const configDir = writeAgentsConfigDir("allow-remote");
    const make = (method: string) =>
      buildAgentSynthesisRunner({
        configDir,
        db: new Database(":memory:"),
        router: remoteRouter,
        method,
      });
    const security = await make("agents.security")?.run("p");
    expect(security).toEqual({ ok: false, reason: "no_eligible_provider" });
    expect(calls).toEqual([]);
    const excellence = await make("agents.excellence")?.run("p");
    expect(excellence).toMatchObject({ ok: true, remote: true });
    expect(calls).toEqual(["agents.excellence.synthesis"]);
  });

  test("U0: under allow-remote, agents.depsUpdate never reaches a remote provider; off stays off", async () => {
    const before = calls.length;
    const runner = buildAgentSynthesisRunner({
      configDir: writeAgentsConfigDir("allow-remote"),
      db: new Database(":memory:"),
      router: remoteRouter,
      method: "agents.depsUpdate",
    });
    expect(await runner?.run("p")).toEqual({ ok: false, reason: "no_eligible_provider" });
    expect(calls).toHaveLength(before);
    expect(LOCAL_ONLY_SYNTHESIS_METHODS.has("agents.depsUpdate")).toBe(true);
    const off = buildAgentSynthesisRunner({
      configDir: writeAgentsConfigDir("off"),
      db: new Database(":memory:"),
      router: remoteRouter,
      method: "agents.depsUpdate",
    });
    expect(off).toBeUndefined();
  });

  test("off stays off for agents.security", () => {
    const runner = buildAgentSynthesisRunner({
      configDir: writeAgentsConfigDir("off"),
      db: new Database(":memory:"),
      router: remoteRouter,
      method: "agents.security",
    });
    expect(runner).toBeUndefined();
  });

  test("localOnly narrows one excellence brief like the local-only methods (X2); off stays off", async () => {
    const make = (mode: "off" | "allow-remote", localOnly: boolean) =>
      buildAgentSynthesisRunner({
        configDir: writeAgentsConfigDir(mode),
        db: new Database(":memory:"),
        router: remoteRouter,
        method: "agents.excellence",
        localOnly,
      });
    const before = calls.length;
    expect(await make("allow-remote", true)?.run("p")).toEqual({
      ok: false,
      reason: "no_eligible_provider",
    });
    expect(calls).toHaveLength(before);
    expect(await make("allow-remote", false)?.run("p")).toMatchObject({ ok: true, remote: true });
    expect(calls).toHaveLength(before + 1);
    expect(make("off", true)).toBeUndefined();
  });
});
