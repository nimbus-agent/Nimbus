import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  fakeSandbox,
  GOOD_OUTPUT,
  type Harness,
  harness,
  KEY,
  PLAN,
  type SpawnCall,
} from "./iac-cost-runner.test-helpers.ts";
import { createIacCostRunner } from "./iac-cost-runner.ts";

let h: Harness;
beforeEach(() => {
  h = harness();
});
afterEach(() => h.cleanup());

const succeed = (call: SpawnCall): void => call.child.finish(0, GOOD_OUTPUT);

describe("refusals: no egress row and no spawn", () => {
  test("Infracost not installed", async () => {
    const sb = fakeSandbox(succeed);
    const r = await createIacCostRunner(h.deps(sb, { resolveBinary: () => undefined })).run(PLAN);
    expect(r.kind).toBe("unavailable");
    expect(r.kind === "unavailable" && r.reason).toContain("not installed");
    expect(sb.calls).toHaveLength(0);
    expect(h.egressRows()).toBe(0);
  });

  test("no API key, or a blank one", async () => {
    for (const v of [null, "  "]) {
      const sb = fakeSandbox(succeed);
      const r = await createIacCostRunner(h.deps(sb, { vault: { get: async () => v } })).run(PLAN);
      expect(r).toEqual({
        kind: "unavailable",
        reason: "no Infracost API key (nimbus vault set infracost.api_key)",
      });
      expect(sb.calls).toHaveLength(0);
    }
    expect(h.egressRows()).toBe(0);
  });

  test("the sandbox cannot confine the policy", async () => {
    const sb = fakeSandbox(succeed, { confine: "no helper" });
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(r).toEqual({
      kind: "unavailable",
      reason: "the sandbox cannot confine Infracost on this machine: no helper",
    });
    expect(sb.calls).toHaveLength(0);
    expect(h.egressRows()).toBe(0);
  });

  test("the scrubber refuses the plan", async () => {
    const sb = fakeSandbox(succeed);
    const r = await createIacCostRunner(h.deps(sb)).run("{nope");
    expect(r).toEqual({
      kind: "unavailable",
      reason: "the plan could not be prepared for Infracost",
    });
    expect(sb.calls).toHaveLength(0);
    expect(h.egressRows()).toBe(0);
  });

  test("an egress append failure means no spawn", async () => {
    const sb = fakeSandbox(succeed);
    h.db.close();
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(r).toEqual({ kind: "unavailable", reason: "egress ledger unavailable" });
    expect(sb.calls).toHaveLength(0);
  });
});

describe("a run", () => {
  test("one egress row, then the estimate", async () => {
    const sb = fakeSandbox(succeed);
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(r.kind).toBe("estimate");
    expect(h.egressRows()).toBe(1);
    expect(sb.calls).toHaveLength(1);
  });

  test("the policy: per-run id, one host, the plan dir and the binary file, no writes", async () => {
    const sb = fakeSandbox(succeed);
    await createIacCostRunner(h.deps(sb)).run(PLAN);
    const p = sb.calls[0]?.opts.policy;
    expect(p?.id).toMatch(/^com\.nimbus\.iac-cost\.[0-9a-f]{16}$/);
    expect(p?.permissions.network).toEqual(["pricing.api.infracost.io"]);
    const runId = p?.id.slice("com.nimbus.iac-cost.".length) ?? "";
    expect(p?.permissions.filesystem).toEqual({
      read: [join(h.runRoot, runId, "plan"), join(h.root, "opt", "infracost", "infracost")],
      write: [],
    });
    expect(sb.confineCalls[0]).toBe(p as NonNullable<typeof p>);
  });

  test("no install read for a system-owned binary (Program Files on Windows)", async () => {
    for (const over of [
      { platform: "win32" as const, resolveBinary: () => "C:\\Program Files\\ic\\infracost.exe" },
      { resolveBinary: () => "/usr/bin/infracost" },
    ]) {
      const sb = fakeSandbox(succeed);
      await createIacCostRunner(h.deps(sb, over)).run(PLAN);
      const p = sb.calls[0]?.opts.policy;
      const runId = p?.id.slice("com.nimbus.iac-cost.".length) ?? "";
      expect(p?.permissions.filesystem.read).toEqual([join(h.runRoot, runId, "plan")]);
    }
  });

  test("the spawn: breakdown args, home as cwd, piped stdio, grants released", async () => {
    const sb = fakeSandbox(succeed);
    await createIacCostRunner(h.deps(sb)).run(PLAN);
    const c = sb.calls[0] as SpawnCall;
    const runDir = dirname(c.opts.cwd);
    expect(c.cmd).toBe(join(h.root, "opt", "infracost", "infracost"));
    expect(c.args).toEqual([
      "breakdown",
      "--path",
      join(runDir, "plan", "plan.json"),
      "--project-name",
      "plan",
      "--format",
      "json",
      "--no-color",
    ]);
    expect(c.opts.cwd).toBe(join(runDir, "home"));
    expect(c.opts.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(c.opts.releaseGrantsOnExit).toBe(true);
  });

  test("the env: the key, the seven switches and the home overrides", async () => {
    const sb = fakeSandbox(succeed);
    await createIacCostRunner(h.deps(sb)).run(PLAN);
    const c = sb.calls[0] as SpawnCall;
    const home = c.opts.cwd;
    expect(c.opts.env).toMatchObject({
      INFRACOST_API_KEY: KEY,
      INFRACOST_SKIP_UPDATE_CHECK: "true",
      INFRACOST_NO_COLOR: "true",
      INFRACOST_ENABLE_CLOUD: "false",
      INFRACOST_ENABLE_CLOUD_UPLOAD: "false",
      INFRACOST_ENABLE_DASHBOARD: "false",
      INFRACOST_PRICING_CACHE_DISABLED: "true",
      INFRACOST_DISABLE_ENVFILE: "true",
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
    });
  });

  test("the copy holds the scrubbed JSON, 0600, and the run dir is removed after", async () => {
    let seen = "";
    let mode = 0;
    const sb = fakeSandbox((call) => {
      const file = call.args[2] as string;
      seen = readFileSync(file, "utf8");
      mode = statSync(file).mode & 0o777;
      succeed(call);
    });
    await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(seen).not.toContain("hunter2");
    expect(JSON.parse(seen)).toHaveProperty("resource_changes");
    if (process.platform !== "win32") expect(mode).toBe(0o600);
    expect(existsSync(dirname((sb.calls[0] as SpawnCall).opts.cwd))).toBe(false);
    expect(readdirSync(h.runRoot)).toEqual([]);
  });

  test("the key never reaches the result", async () => {
    const sb = fakeSandbox((call) => call.child.finish(1, "", `bad key ${KEY}`));
    const r = await createIacCostRunner(h.deps(sb)).run(PLAN);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain("bad key");
  });
});
