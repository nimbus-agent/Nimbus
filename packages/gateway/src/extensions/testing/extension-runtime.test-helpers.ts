import { afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extensionStageRootFor, sandboxCwdFor } from "../../platform/sandbox/sandbox-cwd.ts";
import { computeExtensionTreeDigest } from "../tree-digest.ts";
import type { VerifiedExtensionForSpawn } from "../verified-extension.ts";

/** Every entry in a stage root (each is a per-spawn stage; nothing else is kept there). */
export const stages = (stageRoot: string): string[] =>
  existsSync(stageRoot) ? readdirSync(stageRoot) : [];
/** Where a spawn's observation files go: the gateway's directory, in no grant. */
export const OBS_DIR = join(tmpdir(), "nimbus-ext-runtime-obs");

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupExtensionRuntimeTests() {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const c of cleanups.splice(0).reverse()) c();
  });

  /** A real install tree on disk with its real digest, plus an empty sandbox root. */
  function realInstall(serviceId = "ext_foo"): {
    v: VerifiedExtensionForSpawn;
    sandboxDir: string;
    /** The old per-policy leaf: no longer created or used by the runtime. */
    leaf: string;
    /** Where this service's per-spawn stages live. */
    stageRoot: string;
  } {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-ext-runtime-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const installPath = join(root, "install");
    mkdirSync(join(installPath, "dist"), { recursive: true });
    writeFileSync(join(installPath, "nimbus.extension.json"), "{}");
    writeFileSync(join(installPath, "dist", "index.js"), 'import "./chunk.js";\n');
    writeFileSync(join(installPath, "dist", "chunk.js"), "export const x = 1;\n");
    const sandboxDir = join(root, "sandbox");
    return {
      v: {
        extensionId: "foo.bar",
        serviceId,
        version: "1.2.3",
        installPath,
        entryPath: join(installPath, "dist", "index.js"),
        grants: {
          network: ["api.example.com"],
          read: [join(root, "r1")],
          write: [join(root, "w1")],
        },
        treeDigest: computeExtensionTreeDigest(installPath),
        credentials: {},
      },
      sandboxDir,
      leaf: sandboxCwdFor(sandboxDir, `ext.${serviceId}`),
      stageRoot: extensionStageRootFor(sandboxDir, serviceId),
    };
  }

  return { cleanups, realInstall };
}
