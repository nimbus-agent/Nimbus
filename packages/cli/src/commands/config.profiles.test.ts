import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { relocateConfigEnv, runConfig } from "./testing/config.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runConfig profile awareness and the effective view", () => {
  let env: ReturnType<typeof relocateConfigEnv>;
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
    env = relocateConfigEnv();
  });
  afterEach(() => {
    env.restore();
    process.exitCode = 0;
  });

  it("set writes the active profile file and leaves nimbus.toml untouched", async () => {
    const base = "[telemetry]\nenabled = false\n";
    writeFileSync(join(env.configDir, "nimbus.toml"), base, "utf8");
    writeFileSync(join(env.configDir, ".nimbus-profile"), "work\n", "utf8");
    // NIMBUS_PROFILE is cleared through the env seam, not inherited from the runner's shell.
    await runConfig(["set", "decisions.min_confidence", "0.6"], undefined, {
      env: (k) => (k === "NIMBUS_PROFILE" ? undefined : process.env[k]),
    });
    const target = join(env.configDir, "nimbus.work.toml");
    expect(readFileSync(target, "utf8")).toContain("min_confidence");
    expect(readFileSync(join(env.configDir, "nimbus.toml"), "utf8")).toBe(base);
    expect(out.stdout).toContain(target);
  });

  it("set follows NIMBUS_PROFILE over the marker", async () => {
    writeFileSync(join(env.configDir, ".nimbus-profile"), "work\n", "utf8");
    await runConfig(["set", "decisions.min_confidence", "0.6"], undefined, {
      env: (k) => (k === "NIMBUS_PROFILE" ? "home" : process.env[k]),
    });
    expect(readFileSync(join(env.configDir, "nimbus.home.toml"), "utf8")).toContain(
      "min_confidence",
    );
    expect(existsSync(join(env.configDir, "nimbus.work.toml"))).toBe(false);
  });

  it("validate still reaches the gateway when the marker names an invalid profile", async () => {
    writeFileSync(join(env.configDir, ".nimbus-profile"), "bad name!\n", "utf8");
    const ipc = createMockIpcClient([{ ok: true, errors: [], warnings: [] }]);
    await runConfig(["validate"], undefined, {
      withIpc: (fn) => fn(ipc.client),
      env: (k) => (k === "NIMBUS_PROFILE" ? undefined : process.env[k]),
    });
    expect(ipc.calls[0]).toEqual({ method: "config.validate", params: {} });
  });

  it("explain names a team layer by kind and path, and a not-set path", async () => {
    const team = { kind: "team", id: "team", path: "/c/team.toml" };
    const ipc = createMockIpcClient([
      {
        runningProfile: "default",
        runningProfileSource: "default",
        markerProfile: "default",
        layers: [],
        entries: [],
        blocks: [
          {
            header: "filesystem.roots",
            layer: team,
            entries: [
              {
                path: "filesystem.roots.path",
                value: '"/x"',
                source: { kind: "layer", layer: team },
                shadowed: [],
              },
            ],
          },
        ],
        policyMayRestrict: false,
        notes: [],
      },
      {
        runningProfile: "default",
        runningProfileSource: "default",
        markerProfile: "default",
        layers: [],
        entries: [],
        policyMayRestrict: false,
        notes: [],
      },
    ]);
    const withIpc: NonNullable<Parameters<typeof runConfig>[2]>["withIpc"] = (fn) => fn(ipc.client);
    await runConfig(["explain", "filesystem.roots"], undefined, { withIpc });
    expect(out.stdout).toContain("filesystem.roots from team (/c/team.toml)");
    out.reset();
    await runConfig(["explain", "a.b"], undefined, { withIpc });
    expect(out.stdout).toContain("a.b: (not set)");
  });

  it("plain get still refuses nested keys", async () => {
    await expect(runConfig(["get", "llm.tasks.classification"])).rejects.toThrow(/nested table/);
  });

  it("explain renders source, shadowed value, policy line, fallback and notes", async () => {
    const layer = { kind: "profile", id: "work", path: "/c/nimbus.work.toml" };
    const base = { kind: "base", id: "base", path: "/c/nimbus.toml" };
    const ipc = createMockIpcClient([
      {
        runningProfile: "work",
        markerProfile: "work",
        layers: [],
        entries: [
          {
            path: "decisions.min_confidence",
            value: "0.6",
            source: { kind: "layer", layer },
            shadowed: [{ source: { kind: "layer", layer: base }, value: "0.5" }],
          },
          {
            path: "lan.port",
            value: "9000",
            source: { kind: "env", envVar: "NIMBUS_LAN_PORT" },
            shadowed: [],
          },
        ],
        policyMayRestrict: true,
        sectionFallback: "section [decisions] fell back to defaults",
        notes: ["a note"],
      },
    ]);
    await runConfig(["explain", "decisions.min_confidence"], undefined, {
      withIpc: (fn) => fn(ipc.client),
    });
    expect(ipc.calls[0]).toEqual({
      method: "config.explain",
      params: { path: "decisions.min_confidence" },
    });
    expect(out.stdout).toContain("decisions.min_confidence = 0.6");
    expect(out.stdout).toContain("profile work (/c/nimbus.work.toml)");
    expect(out.stdout).toContain("shadows 0.5 from base (/c/nimbus.toml)");
    expect(out.stdout).toContain("env NIMBUS_LAN_PORT");
    expect(out.stdout).toContain("org policy may further restrict this");
    expect(out.stdout).toContain("section [decisions] fell back to defaults");
    expect(out.stdout).toContain("a note");
  });

  it("--effective without a gateway explains itself and exits 1", async () => {
    const { GatewayNotRunningError } = await import("../lib/with-gateway-ipc.ts");
    const withIpc = (): Promise<never> => Promise.reject(new GatewayNotRunningError());
    await runConfig(["get", "--effective", "a.b.c"], undefined, { withIpc });
    expect(out.stdout).toContain(
      "the effective view needs a running gateway — start it with `nimbus start`",
    );
    expect(process.exitCode).toBe(1);
  });

  it("--effective rethrows a failure that is not a missing gateway", async () => {
    const withIpc = (): Promise<never> => Promise.reject(new Error("socket reset"));
    await expect(
      runConfig(["get", "--effective", "a.b.c"], undefined, { withIpc }),
    ).rejects.toThrow("socket reset");
  });

  it("list --effective --json without a gateway keeps stdout empty for JSON consumers", async () => {
    const { GatewayNotRunningError } = await import("../lib/with-gateway-ipc.ts");
    const withIpc = (): Promise<never> => Promise.reject(new GatewayNotRunningError());
    await runConfig(["list", "--effective", "--json"], undefined, { withIpc });
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("the effective view needs a running gateway");
    expect(process.exitCode).toBe(1);
  });

  it("list --effective --json passes through the explain document", async () => {
    const doc = {
      runningProfile: "default",
      markerProfile: "default",
      layers: [],
      entries: [],
      policyMayRestrict: false,
      notes: [],
    };
    const ipc = createMockIpcClient([doc]);
    await runConfig(["list", "--effective", "--json"], undefined, {
      withIpc: (fn) => fn(ipc.client),
    });
    expect(ipc.calls[0]).toEqual({ method: "config.explain", params: {} });
    expect(JSON.parse(out.stdout)).toEqual(doc);
  });
});
