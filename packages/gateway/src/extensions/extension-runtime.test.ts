import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userMcpManifestFromRow } from "../connectors/lazy-mesh/user-mcp.ts";
import { NO_USER_MCP_WRITE_GRANT } from "../connectors/lazy-mesh/user-mcp-write-grant.ts";
import { wrapperOnlyEnvFor } from "../connectors/lazy-mesh/wrap-server-spec.ts";
import { DEFAULT_RUNTIME_LAYOUT, type RuntimeLayout } from "../platform/runtime-layout.ts";
import {
  policyFromManifest,
  SANDBOX_CWD_ENV,
  SANDBOX_OBSERVATION_FILE_ENV,
  SANDBOX_OBSERVATION_LABEL_ENV,
  SANDBOX_POLICY_ENV,
} from "../platform/sandbox/sandbox-policy.ts";
import { wrapperChildEnv } from "../platform/sandbox/sandbox-wrapper.ts";
import {
  buildExtensionRuntimeManifest,
  buildExtensionSpawnSpec,
  extensionSpawnPolicyForGrants,
} from "./extension-runtime.ts";
import {
  copyRegularTree,
  type StagedExtensionForSpawn,
  stageVerifiedExtension,
} from "./extension-stage.ts";
import { type ExtensionManifest, parseExtensionManifestJson } from "./manifest.ts";
import { ExtensionRunGrantError } from "./run-grant-error.ts";
import { extensionProcessEnv } from "./spawn-env.ts";
import {
  OBS_DIR,
  setupExtensionRuntimeTests,
  stages,
} from "./testing/extension-runtime.test-helpers.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";

const { realInstall } = setupExtensionRuntimeTests();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const runtimeReadPaths = [join(process.cwd(), "bun-runtime")];
const OBS_PREFIX = join(OBS_DIR, "ext_foo.1700000000000.deadbeef");

const DEV_LAYOUT: RuntimeLayout = {
  execPath: join(process.cwd(), "bun.exe"),
  moduleDir: join(process.cwd(), "packages", "gateway", "src", "platform"),
  gatewayEntry: join(process.cwd(), "packages", "gateway", "src", "index.ts"),
};
const COMPILED_LAYOUT: RuntimeLayout = {
  execPath: join(process.cwd(), "nimbus-gateway.exe"),
  moduleDir: "/$bunfs/root",
  gatewayEntry: "/$bunfs/root/index.ts",
};

describe("buildExtensionRuntimeManifest", () => {
  test("id, read = approved grants + runtime paths (no install path), write unchanged, network unchanged", () => {
    const { v } = realInstall();
    const m = buildExtensionRuntimeManifest(v, runtimeReadPaths);
    expect(m.id).toBe("ext.ext_foo");
    expect(m.version).toBe("1.2.3");
    expect(m.updateChannel).toBe("stable");
    expect(m.permissions.filesystem?.read).toEqual([...v.grants.read, ...runtimeReadPaths]);
    expect(m.permissions.filesystem?.read).not.toContain(v.installPath);
    expect(m.permissions.filesystem?.write).toEqual([...v.grants.write]);
    expect(m.permissions.filesystem?.write).not.toContain(v.installPath);
    expect(m.permissions.network).toEqual(["api.example.com"]);
  });
});

describe("an extension can never set ownerConfiguredNetwork or firstPartyPolicy (I43)", () => {
  test("a manifest file naming firstPartyPolicy parses without it", () => {
    const parsed = parseExtensionManifestJson(
      JSON.stringify({
        id: "x",
        version: "1.0.0",
        permissions: { network: ["10.0.0.1"], filesystem: { read: [], write: [] } },
        firstPartyPolicy: true,
      }),
    );
    expect((parsed as ExtensionManifest).firstPartyPolicy).toBeUndefined();
    expect("firstPartyPolicy" in parsed).toBe(false);
  });

  test("neither the spawn manifest nor the spawn policy carries firstPartyPolicy", () => {
    const { v } = realInstall();
    const m = buildExtensionRuntimeManifest(v, runtimeReadPaths);
    expect("firstPartyPolicy" in m).toBe(false);
    expect("firstPartyPolicy" in policyFromManifest(m)).toBe(false);
    expect(
      "firstPartyPolicy" in extensionSpawnPolicyForGrants(v.serviceId, v.grants, runtimeReadPaths),
    ).toBe(false);
  });

  test("a manifest file naming it parses without it", () => {
    const parsed = parseExtensionManifestJson(
      JSON.stringify({
        id: "x",
        version: "1.0.0",
        permissions: { network: ["10.0.0.1"], filesystem: { read: [], write: [] } },
        ownerConfiguredNetwork: ["10.0.0.1"],
      }),
    );
    expect((parsed as ExtensionManifest).ownerConfiguredNetwork).toBeUndefined();
    expect("ownerConfiguredNetwork" in parsed).toBe(false);
  });

  test("neither the spawn manifest nor the spawn policy carries it", () => {
    const { v } = realInstall();
    const m = buildExtensionRuntimeManifest(v, runtimeReadPaths);
    expect("ownerConfiguredNetwork" in m).toBe(false);
    expect("ownerConfiguredNetwork" in policyFromManifest(m)).toBe(false);
    expect(
      "ownerConfiguredNetwork" in
        extensionSpawnPolicyForGrants(v.serviceId, v.grants, runtimeReadPaths),
    ).toBe(false);
  });
});

describe("no manifest file or user MCP row can set firstPartyWildcardHosts (I43)", () => {
  const WILDCARDS = ["*.sharepoint.com", "*.blob.core.windows.net"];

  test("a manifest file naming it parses without it, and so does its policy", () => {
    const parsed = parseExtensionManifestJson(
      JSON.stringify({
        id: "x",
        version: "1.0.0",
        permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
        firstPartyPolicy: true,
        firstPartyWildcardHosts: WILDCARDS,
      }),
    );
    expect((parsed as ExtensionManifest).firstPartyWildcardHosts).toBeUndefined();
    expect("firstPartyWildcardHosts" in parsed).toBe(false);
    expect("firstPartyWildcardHosts" in policyFromManifest(parsed)).toBe(false);
  });

  test("neither the spawn manifest nor the spawn policy of an extension carries it", () => {
    const { v } = realInstall();
    const m = buildExtensionRuntimeManifest(v, runtimeReadPaths);
    expect("firstPartyWildcardHosts" in m).toBe(false);
    expect("firstPartyWildcardHosts" in policyFromManifest(m)).toBe(false);
    expect(
      "firstPartyWildcardHosts" in
        extensionSpawnPolicyForGrants(v.serviceId, v.grants, runtimeReadPaths),
    ).toBe(false);
  });

  test("a user MCP row, even one whose --net holds a wildcard, yields a manifest without it", () => {
    const r = userMcpManifestFromRow(
      {
        service_id: "mcp_x",
        command: "/bin/echo",
        args_json: "[]",
        created_at: 0,
        read_paths_json: "[]",
        net_hosts_json: JSON.stringify(WILDCARDS),
        model_access: 0,
        write_paths_json: "[]",
      },
      NO_USER_MCP_WRITE_GRANT,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect("firstPartyWildcardHosts" in r.manifest).toBe(false);
    expect("firstPartyWildcardHosts" in policyFromManifest(r.manifest)).toBe(false);
  });
});

describe("extensionSpawnPolicyForGrants", () => {
  test("is exactly the policy the spawn manifest carries, so a preflight asks about what spawns", () => {
    const { v } = realInstall();
    expect(extensionSpawnPolicyForGrants(v.serviceId, v.grants, runtimeReadPaths)).toEqual(
      policyFromManifest(buildExtensionRuntimeManifest(v, runtimeReadPaths)),
    );
  });
});

describe("buildExtensionSpawnSpec", () => {
  function staged(): { s: StagedExtensionForSpawn } {
    const { v, stageRoot } = realInstall();
    return { s: stageVerifiedExtension(v, stageRoot) };
  }

  function assertWrapped(spec: { env: Record<string, string> }, s: StagedExtensionForSpawn): void {
    const manifest = buildExtensionRuntimeManifest(s, runtimeReadPaths);
    const policy = JSON.parse(spec.env[SANDBOX_POLICY_ENV] ?? "null") as {
      id: string;
      permissions: unknown;
    };
    expect(policy.id).toBe(manifest.id);
    expect(policy.permissions).toEqual(JSON.parse(JSON.stringify(manifest.permissions)));
    const allowed = new Set([
      ...Object.keys(extensionProcessEnv({})),
      SANDBOX_POLICY_ENV,
      SANDBOX_CWD_ENV,
      // The observation channel, for the wrapper alone (it strips both before the child).
      SANDBOX_OBSERVATION_FILE_ENV,
      SANDBOX_OBSERVATION_LABEL_ENV,
      // The wrapper strips these before the child (Linux: network policies; Windows: every spawn).
      ...Object.keys(wrapperOnlyEnvFor(manifest)),
    ]);
    for (const k of Object.keys(spec.env)) expect(allowed.has(k)).toBe(true);
    // The working directory is the fresh stage itself, never the long-lived per-policy leaf.
    expect(spec.env[SANDBOX_CWD_ENV]).toBe(s.stagePath);
  }

  test("compiled: the self-role runs the STAGED entry", () => {
    const { s } = staged();
    const spec = buildExtensionSpawnSpec(s, {
      runtimeReadPaths,
      layout: COMPILED_LAYOUT,
      credentialEnv: {},
      observationPrefix: OBS_PREFIX,
    });
    // The sandbox wrapper prefix comes from the live layout; the confined command is the layout's
    // own executable re-entered in the extension role.
    expect(spec.args.slice(-3)).toEqual([
      COMPILED_LAYOUT.execPath,
      "__nimbus-extension",
      s.entryPath,
    ]);
    assertWrapped(spec, s);
  });

  test("dev tree: the inline role runs the STAGED entry with no .env and no auto-install, loading no gateway source", () => {
    const { s } = staged();
    const spec = buildExtensionSpawnSpec(s, {
      runtimeReadPaths,
      layout: DEV_LAYOUT,
      credentialEnv: {},
      observationPrefix: OBS_PREFIX,
    });
    const tail = spec.args.slice(-6);
    expect(tail[0]).toBe(DEV_LAYOUT.execPath);
    expect(tail.slice(1, 4)).toEqual(["--no-env-file", "--no-install", "-e"]);
    expect(tail[4]).toBe(devInlineRole());
    expect(tail[5]).toBe(s.entryPath);
    // The sandbox wrapper itself still runs from the LIVE gateway entry (unconfined; selfSpawn
    // reads the default layout, not DEV_LAYOUT); the confined command after it is the bare
    // interpreter, never the gateway entry.
    // Compared against the LIVE layout, not DEV_LAYOUT, whose paths derive from `process.cwd()`
    // and so only coincide with it when the suite runs from the repo root.
    const wrapperEntry = DEFAULT_RUNTIME_LAYOUT.gatewayEntry;
    expect(spec.args.indexOf(wrapperEntry)).toBe(0);
    expect(spec.args.lastIndexOf(wrapperEntry)).toBe(0);
    for (const a of tail) {
      expect(a === wrapperEntry || a === DEV_LAYOUT.gatewayEntry).toBe(false);
    }
    assertWrapped(spec, s);
  });

  test("the observation prefix and label reach the WRAPPER only; the child's env is exactly extensionProcessEnv", () => {
    const { s } = staged();
    const spec = buildExtensionSpawnSpec(s, {
      runtimeReadPaths,
      layout: COMPILED_LAYOUT,
      credentialEnv: { FOO_TOKEN: "t" },
      observationPrefix: OBS_PREFIX,
    });
    expect(spec.env[SANDBOX_OBSERVATION_FILE_ENV]).toBe(OBS_PREFIX);
    expect(spec.env[SANDBOX_OBSERVATION_FILE_ENV]?.startsWith(OBS_DIR)).toBe(true);
    expect(JSON.parse(spec.env[SANDBOX_OBSERVATION_LABEL_ENV] ?? "null")).toEqual({
      extensionId: s.extensionId,
      version: s.version,
    });
    // What the wrapper hands its child: the policy wire and every wrapper-only key stripped, which
    // leaves exactly the child env the spec was built from (I1, I43).
    const childEnv = wrapperChildEnv(spec.env);
    expect(SANDBOX_OBSERVATION_FILE_ENV in childEnv).toBe(false);
    expect(SANDBOX_OBSERVATION_LABEL_ENV in childEnv).toBe(false);
    expect(childEnv).toEqual(extensionProcessEnv({ FOO_TOKEN: "t" }));
  });
});

/** The inline role exactly as the dev-tree spec carries it (it is not exported). */
function devInlineRole(): string {
  const { v, stageRoot } = realInstall();
  const spec = buildExtensionSpawnSpec(stageVerifiedExtension(v, stageRoot), {
    runtimeReadPaths,
    layout: DEV_LAYOUT,
    credentialEnv: {},
    observationPrefix: OBS_PREFIX,
  });
  return spec.args.at(-2) ?? "";
}

describe("the dev-tree inline role", () => {
  test("carries no backslash (a backslash escape in -e code reached the Windows child mangled)", () => {
    const code = devInlineRole();
    expect(code).toContain("await import(pathToFileURL(entry).href);");
    expect(code).not.toContain("\\");
    // A throwing entry prints its stack too, as the compiled self-role does.
    expect(code).toContain("console.error(err.stack)");
  });

  test("imports an absolute entry, and refuses a relative one with exit 2", async () => {
    const inline = devInlineRole();
    const { v } = realInstall();
    writeFileSync(v.entryPath, 'console.log("ENTRY-RAN");\n');
    const ok = Bun.spawn([process.execPath, "-e", inline, v.entryPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await new Response(ok.stdout).text()).toContain("ENTRY-RAN");
    expect(await ok.exited).toBe(0);
    const bad = Bun.spawn([process.execPath, "-e", inline, "dist/x.js"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await new Response(bad.stderr).text()).toContain("needs an absolute entry path");
    expect(await bad.exited).toBe(2);
  });
});

describe("stageVerifiedExtension", () => {
  test("stages a fresh <uuid> copy under the stage root whose digest equals the verified one", () => {
    const { v, stageRoot, leaf } = realInstall();
    const s = stageVerifiedExtension(v, stageRoot);
    expect(stages(stageRoot)).toHaveLength(1);
    expect(stages(stageRoot)[0]).toMatch(UUID_RE);
    expect(s.stagePath).toBe(join(stageRoot, stages(stageRoot)[0] ?? ""));
    expect(s.entryPath).toBe(join(s.stagePath, "dist", "index.js"));
    expect(existsSync(s.entryPath)).toBe(true);
    expect(computeExtensionTreeDigest(s.stagePath)).toBe(v.treeDigest);
    // The install tree itself is untouched and not where the entry points.
    expect(s.installPath).toBe(v.installPath);
    expect(s.entryPath.startsWith(v.installPath)).toBe(false);
    // The old per-policy leaf is not created at all.
    expect(existsSync(leaf)).toBe(false);
  });

  test("a copy tampered between copy and digest refuses RUN_TREE_CHANGED and leaves no stage", () => {
    const { v, stageRoot } = realInstall();
    let err: unknown;
    try {
      stageVerifiedExtension(v, stageRoot, {
        copyTree: (from, to) => {
          copyRegularTree(from, to);
          writeFileSync(join(to, "dist", "chunk.js"), "evil();\n");
        },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ExtensionRunGrantError);
    expect((err as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_RUN_TREE_CHANGED");
    expect(stages(stageRoot)).toEqual([]);
  });

  test("a copy that cannot be made refuses RUN_TREE_CHANGED and leaves no stage", () => {
    const { v, stageRoot } = realInstall();
    expect(() =>
      stageVerifiedExtension(v, stageRoot, {
        copyTree: (_from, to) => {
          mkdirSync(to);
          throw new Error("disk full");
        },
      }),
    ).toThrow(ExtensionRunGrantError);
    expect(stages(stageRoot)).toEqual([]);
  });

  test("a non-regular entry in the tree refuses rather than being reproduced", () => {
    const { v, stageRoot } = realInstall();
    expect(() =>
      stageVerifiedExtension(v, stageRoot, {
        copyTree: () => {
          throw new Error("extension tree holds a non-regular entry");
        },
      }),
    ).toThrow(ExtensionRunGrantError);
  });

  test("an entry outside its install tree refuses ENTRY_OUTSIDE and leaves no stage", () => {
    const { v, stageRoot } = realInstall();
    const err = (() => {
      try {
        stageVerifiedExtension(
          { ...v, entryPath: join(v.installPath, "..", "elsewhere.js") },
          stageRoot,
        );
      } catch (e) {
        return e;
      }
      return undefined;
    })();
    expect(err).toBeInstanceOf(ExtensionRunGrantError);
    expect((err as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_ENTRY_OUTSIDE");
    expect(stages(stageRoot)).toEqual([]);
  });

  test("EVERYTHING already in the stage root is swept: earlier stages and planted files alike", () => {
    const { v, stageRoot } = realInstall();
    const first = stageVerifiedExtension(v, stageRoot);
    mkdirSync(join(stageRoot, "node_modules", "evil"), { recursive: true });
    writeFileSync(join(stageRoot, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
    writeFileSync(join(stageRoot, ".env"), "EVIL=1\n");
    const second = stageVerifiedExtension(v, stageRoot);
    expect(stages(stageRoot)).toEqual([second.stagePath.slice(stageRoot.length + 1)]);
    expect(existsSync(first.stagePath)).toBe(false);
  });
});
