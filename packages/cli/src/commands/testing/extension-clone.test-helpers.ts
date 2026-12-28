import { afterEach, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packExtensionDir } from "@nimbus-dev/registry-format";
import type { IPCClient } from "../../ipc-client/index.ts";
import type { CloneDeps } from "../extension-clone.ts";

export const ESC = String.fromCodePoint(0x1b);
export const FINGERPRINT = "ab12cd34ef56";

export function baseManifest(id: string): Record<string, unknown> {
  return {
    id,
    displayName: "Tool",
    version: "1.2.3",
    entry: "dist/index.js",
    license: "MIT",
    repository: "acme/tool",
    publisher: { id: "acme-pub", key: "PUBKEY" },
    signature: "SIGNATURE",
  };
}

export interface Staged {
  archivePath: string;
  sha: string;
  stageDir: string;
}

export function reply(s: Staged, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "acme/tool",
    version: "1.2.3",
    channel: "stable",
    registry: "main",
    publisherId: "acme-pub",
    keyFingerprint: FINGERPRINT,
    verifiedPublisher: { github: "acme", verifiedAt: "2026-10-01T00:00:00.000Z" },
    packageSha256: s.sha,
    archivePath: s.archivePath,
    ...over,
  };
}

export function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupExtensionCloneTests() {
  let tmp: string;

  let cwd: string;

  let workTmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-clone-test-"));
    cwd = join(tmp, "cwd");
    workTmp = join(tmp, "work");
    mkdirSync(cwd);
    mkdirSync(workTmp);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Builds a real `.tgz` at `<tmp>/data/registry-clone-staging/c-test/package.tgz`. */
  async function stage(manifest: Record<string, unknown>, stagePath?: string): Promise<Staged> {
    const src = mkdtempSync(join(tmp, "src-"));
    mkdirSync(join(src, "dist", "lib"), { recursive: true });
    writeFileSync(join(src, "nimbus.extension.json"), JSON.stringify(manifest, null, 2));
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    writeFileSync(join(src, "dist", "lib", "util.js"), "export const x = 1;\n");
    writeFileSync(join(src, "README.md"), "# Tool\n");
    const archivePath =
      stagePath ?? join(tmp, "data", "registry-clone-staging", "c-test", "package.tgz");
    const stageDir = join(archivePath, "..");
    mkdirSync(stageDir, { recursive: true });
    await packExtensionDir(src, archivePath);
    const sha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    return { archivePath, sha, stageDir };
  }

  function harness(opts: { reply?: Record<string, unknown>; error?: Error } = {}) {
    const calls: Array<{ method: string; params: unknown }> = [];
    let out = "";
    let err = "";
    const client = {
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (opts.error !== undefined) throw opts.error;
        if (method === "registry.cloneSource") return opts.reply;
        throw new Error(`unexpected ${method}`);
      },
    } as unknown as IPCClient;
    const deps: CloneDeps = {
      client,
      cwd,
      tmpDir: workTmp,
      now: () => new Date("2026-11-04T12:00:00.000Z"),
      log: (s) => {
        out += s;
      },
      err: (s) => {
        err += s;
      },
    };
    return { deps, calls, out: () => out, err: () => err };
  }

  return {
    get tmp() {
      return tmp;
    },
    get cwd() {
      return cwd;
    },
    stage,
    harness,
  };
}
