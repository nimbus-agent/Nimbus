import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { setupI49 } from "./testing/i49-extension-eval.test-helpers.ts";

describe("I49 — extension code runs for evaluation only offline, without credentials", () => {
  const { PLANTED, writePackage } = setupI49();

  test("behavioural: the record door gets the same zero-reach policy, eval id and baseline-only env", async () => {
    const { SANDBOX_POLICY_ENV, SANDBOX_CWD_ENV } = await import(
      "../platform/sandbox/sandbox-policy.ts"
    );
    const { isExtensionBaselineEnvKey } = await import("../extensions/spawn-env.ts");
    const { loadEvalPackage } = await import("../extensions/eval/eval-source.ts");
    const { runEvalRecordSession } = await import("../extensions/eval/eval-runtime.ts");
    const { pkg, sandboxDir, runtimeReadPaths } = writePackage();
    const src = await loadEvalPackage(pkg, { baselineOnly: true });
    const order: string[] = [];
    const policies: unknown[] = [];
    const specs: { env: Record<string, string> }[] = [];
    const out = await runEvalRecordSession(
      src,
      { name: "rec", cases: [{ name: "c", tool: "echo", input: {} }] },
      {
        sandboxDir,
        runtimeReadPaths,
        canConfine: (p) => {
          order.push("canConfine");
          policies.push(p);
          return null;
        },
        createClient: (_id, servers) => {
          order.push("createClient");
          const [key] = Object.keys(servers);
          for (const spec of Object.values(servers)) specs.push(spec);
          return {
            listToolsWithErrors: async () => ({
              tools: {
                [`${key}_echo`]: {
                  execute: async () => ({ content: [{ type: "text", text: "x" }] }),
                },
              },
              errors: {},
            }),
            disconnect: async () => {},
          };
        },
      },
    );
    expect(out.first).toHaveLength(1);
    expect(out.second).toHaveLength(1);
    // One policy check, then one client per pass, each over the same spec shape.
    expect(order).toEqual(["canConfine", "createClient", "createClient"]);
    expect(policies).toEqual([
      {
        id: `eval.${src.serviceId}`,
        permissions: { network: [], filesystem: { read: runtimeReadPaths, write: [] } },
      },
    ]);
    expect(specs).toHaveLength(2);
    const plantedValues = Object.values(PLANTED);
    for (const spec of specs) {
      const env = spec.env;
      const policy = JSON.parse(env[SANDBOX_POLICY_ENV] ?? "null") as {
        id: string;
        permissions: { network: unknown[]; filesystem: { read: string[]; write: string[] } };
      };
      expect(policy.id).toBe(`eval.${src.serviceId}`);
      expect(policy.permissions.network).toEqual([]);
      expect(policy.permissions.filesystem).toEqual({ read: runtimeReadPaths, write: [] });
      const cwd = env[SANDBOX_CWD_ENV] ?? "";
      expect(isAbsolute(cwd)).toBe(true);
      expect(relative(sandboxDir, cwd).startsWith("..")).toBe(false);
      for (const [k, v] of Object.entries(env)) {
        expect(Object.hasOwn(PLANTED, k)).toBe(false);
        expect(plantedValues).not.toContain(v);
        const allowed =
          isExtensionBaselineEnvKey(k) || k === SANDBOX_POLICY_ENV || k === SANDBOX_CWD_ENV;
        expect(allowed).toBe(true);
      }
    }
    expect(readdirSync(sandboxDir).filter((n) => n !== "ext-stage")).toEqual([]);
  });

  test("behavioural: the record door refuses a sandbox that cannot confine before anything is staged", async () => {
    const { EvalRunError, loadEvalPackage } = await import("../extensions/eval/eval-source.ts");
    const { runEvalRecordSession } = await import("../extensions/eval/eval-runtime.ts");
    const { pkg, sandboxDir, runtimeReadPaths } = writePackage();
    const src = await loadEvalPackage(pkg, { baselineOnly: true });
    const order: string[] = [];
    const err = await runEvalRecordSession(
      src,
      { name: "rec", cases: [{ name: "c", tool: "echo", input: {} }] },
      {
        sandboxDir,
        runtimeReadPaths,
        canConfine: () => {
          order.push("canConfine");
          return "no sandbox here";
        },
        createClient: () => {
          order.push("createClient");
          throw new Error("must not be reached");
        },
      },
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EvalRunError);
    expect((err as InstanceType<typeof EvalRunError>).code).toBe("ERR_EVAL_SANDBOX_UNAVAILABLE");
    expect(order).toEqual(["canConfine"]);
    expect(readdirSync(sandboxDir)).toEqual([]);
  });

  test("behavioural: the baseline door gets the same zero-reach policy, eval id and baseline-only env", async () => {
    const { SANDBOX_POLICY_ENV, SANDBOX_CWD_ENV } = await import(
      "../platform/sandbox/sandbox-policy.ts"
    );
    const { isExtensionBaselineEnvKey } = await import("../extensions/spawn-env.ts");
    const { loadEvalPackage } = await import("../extensions/eval/eval-source.ts");
    const { runEvalBaselineSession } = await import("../extensions/eval/eval-runtime.ts");
    const { pkg, sandboxDir, runtimeReadPaths } = writePackage();
    const src = await loadEvalPackage(pkg, { baselineOnly: true });
    expect(src.suites).toEqual([]);
    const order: string[] = [];
    const policies: unknown[] = [];
    const specs: { env: Record<string, string> }[] = [];
    const baseline = await runEvalBaselineSession(src, {
      sandboxDir,
      runtimeReadPaths,
      canConfine: (p) => {
        order.push("canConfine");
        policies.push(p);
        return null;
      },
      createClient: (_id, servers) => {
        order.push("createClient");
        const [key] = Object.keys(servers);
        for (const spec of Object.values(servers)) specs.push(spec);
        return {
          listToolDefinitionsWithErrors: async () => ({
            definitions: {
              [String(key)]: { echo: { name: "echo", inputSchema: { type: "object" } } },
            },
            errors: {},
          }),
          disconnect: async () => {},
        };
      },
    });
    expect(baseline).toEqual({ scorer: 1, passed: true, tools: 1 });
    expect(order).toEqual(["canConfine", "createClient"]);
    expect(policies).toEqual([
      {
        id: `eval.${src.serviceId}`,
        permissions: { network: [], filesystem: { read: runtimeReadPaths, write: [] } },
      },
    ]);
    expect(specs).toHaveLength(1);
    const env = specs[0]?.env ?? {};
    const policy = JSON.parse(env[SANDBOX_POLICY_ENV] ?? "null") as {
      id: string;
      permissions: { network: unknown[]; filesystem: { read: string[]; write: string[] } };
    };
    expect(policy.id).toBe(`eval.${src.serviceId}`);
    expect(policy.permissions.network).toEqual([]);
    expect(policy.permissions.filesystem).toEqual({ read: runtimeReadPaths, write: [] });
    const cwd = env[SANDBOX_CWD_ENV] ?? "";
    expect(isAbsolute(cwd)).toBe(true);
    expect(relative(sandboxDir, cwd).startsWith("..")).toBe(false);
    const plantedValues = Object.values(PLANTED);
    for (const [k, v] of Object.entries(env)) {
      expect(Object.hasOwn(PLANTED, k)).toBe(false);
      expect(plantedValues).not.toContain(v);
      const allowed =
        isExtensionBaselineEnvKey(k) || k === SANDBOX_POLICY_ENV || k === SANDBOX_CWD_ENV;
      expect(allowed).toBe(true);
    }
    expect(readdirSync(sandboxDir).filter((n) => n !== "ext-stage")).toEqual([]);
  });
});
