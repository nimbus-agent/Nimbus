import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROLE_SENTINELS, type RuntimeLayout } from "../../platform/runtime-layout.ts";
import {
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_LABEL_ENV,
  HANDSHAKE_REASON_FILE_ENV,
} from "../../platform/sandbox/sandbox-policy.ts";
import { wrapHandshakeSpec } from "../handshake-spec.ts";
import { discardEvalStage, loadEvalPackage, stageEvalPackage } from "./eval-source.ts";
import { buildExtensionEvalSpawnSpec, type EvalStagedPackage } from "./eval-spawn-spec.ts";

// An eval of a package whose manifest declares `contractVersions` spawns behind the
// `__nimbus-handshake` role, as a run does; a package that declares nothing spawns exactly as it did
// before the role existed (eval-spawn-spec.test.ts pins that shape and is unchanged).

const runtimeReadPaths = [join(process.cwd(), "bun-runtime")];
const COMPILED_LAYOUT: RuntimeLayout = {
  execPath: join(process.cwd(), "nimbus-gateway.exe"),
  moduleDir: "/$bunfs/root",
  gatewayEntry: "/$bunfs/root/index.ts",
};
const plain: EvalStagedPackage = {
  serviceId: "ext_acme_x",
  version: "1.2.3",
  stagePath: join(tmpdir(), "eval-stage-x"),
  entryPath: join(tmpdir(), "eval-stage-x", "index.js"),
};
const HANDSHAKE_KEYS = [HANDSHAKE_DECLARED_ENV, HANDSHAKE_LABEL_ENV, HANDSHAKE_REASON_FILE_ENV];

describe("buildExtensionEvalSpawnSpec — the contract-version handshake", () => {
  const deps = { runtimeReadPaths, layout: COMPILED_LAYOUT };

  test("a declaring package is wrapped in the handshake role, labelled eval.<serviceId>, no reason file", () => {
    const inner = buildExtensionEvalSpawnSpec(plain, deps);
    const spec = buildExtensionEvalSpawnSpec({ ...plain, contractVersions: ["1", "2"] }, deps);
    expect(spec).toEqual(
      wrapHandshakeSpec(inner, { declared: ["1", "2"], label: "eval.ext_acme_x" }, COMPILED_LAYOUT),
    );
    // The role sits in front of the unchanged sandboxed spec.
    const at = spec.args.indexOf(ROLE_SENTINELS.handshake);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(spec.args.slice(at + 1)).toEqual([inner.command, ...inner.args]);
    expect(spec.env[HANDSHAKE_DECLARED_ENV]).toBe('["1","2"]');
    expect(spec.env[HANDSHAKE_LABEL_ENV]).toBe("eval.ext_acme_x");
    expect(spec.env[HANDSHAKE_REASON_FILE_ENV]).toBeUndefined();
  });

  test("a package that declares nothing spawns exactly the spec it did before the role", () => {
    const spec = buildExtensionEvalSpawnSpec(plain, deps);
    expect(spec.args).not.toContain(ROLE_SENTINELS.handshake);
    for (const k of HANDSHAKE_KEYS) expect(spec.env[k]).toBeUndefined();
    // The declaring spawn's inner half IS this spec, so the two differ only by the wrapper.
    const wrapped = buildExtensionEvalSpawnSpec({ ...plain, contractVersions: ["1"] }, deps);
    const innerEnv = Object.fromEntries(
      Object.entries(wrapped.env).filter(([k]) => !HANDSHAKE_KEYS.includes(k)),
    );
    expect(innerEnv).toEqual(spec.env);
  });
});

describe("eval source carries the declaration from the one verified parse to the stage", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  function writePackage(manifestExtra: Record<string, unknown>): {
    pkg: string;
    sandboxDir: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "nimbus-eval-hs-"));
    roots.push(root);
    const pkg = join(root, "pkg");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(
      join(pkg, "nimbus.extension.json"),
      JSON.stringify({
        id: "com.example.hs",
        version: "1.0.0",
        entry: "dist/index.js",
        ...manifestExtra,
      }),
    );
    writeFileSync(join(pkg, "dist", "index.js"), "export {};\n");
    const sandboxDir = join(root, "sandbox");
    mkdirSync(sandboxDir, { recursive: true });
    return { pkg, sandboxDir };
  }

  test("a declaring manifest: loadEvalPackage reads contractVersions and the stage keeps them", async () => {
    const { pkg, sandboxDir } = writePackage({ contractVersions: ["1"] });
    const src = await loadEvalPackage(pkg, { baselineOnly: true });
    expect(src.contractVersions).toEqual(["1"]);
    const stage = stageEvalPackage(src, sandboxDir);
    try {
      expect(stage.contractVersions).toEqual(["1"]);
    } finally {
      discardEvalStage(stage);
    }
  });

  test("a manifest that declares nothing: neither the source nor the stage has the field", async () => {
    const { pkg, sandboxDir } = writePackage({});
    const src = await loadEvalPackage(pkg, { baselineOnly: true });
    expect("contractVersions" in src).toBe(false);
    const stage = stageEvalPackage(src, sandboxDir);
    try {
      expect("contractVersions" in stage).toBe(false);
    } finally {
      discardEvalStage(stage);
    }
  });
});
