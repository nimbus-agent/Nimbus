import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The state and hooks each file's "I49 — extension code runs for evaluation only offline, without credentials" block starts with. Call it once, first in the block. */
export function setupI49() {
  // The eval runtime is driven for real (a real package on disk, the real loader, stager and spec
  // builder); only the MCP client is a fake, which RECORDS the spec it would have spawned. Nothing
  // here spawns a process.
  const roots: string[] = [];

  const PLANTED: Readonly<Record<string, string>> = {
    I49_TOKEN: "pl49a-tok",
    GITHUB_TOKEN: "pl49b-ghp",
    NIMBUS_I49_SECRET: "pl49c-sec",
  };

  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const [k, v] of Object.entries(PLANTED)) {
      saved.set(k, process.env[k]);
      process.env[k] = v;
    }
  });

  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    saved.clear();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  /** A package that DECLARES a credential and a network host: neither may reach the eval spawn. */
  function writePackage(): { pkg: string; sandboxDir: string; runtimeReadPaths: string[] } {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-i49-")));
    roots.push(root);
    const pkg = join(root, "pkg");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    mkdirSync(join(pkg, "evals"), { recursive: true });
    writeFileSync(
      join(pkg, "nimbus.extension.json"),
      JSON.stringify({
        id: "com.example.i49",
        version: "1.0.0",
        entry: "dist/index.js",
        permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
        credentials: { token: { env: "I49_TOKEN" } },
      }),
    );
    writeFileSync(join(pkg, "dist", "index.js"), "export {};\n");
    writeFileSync(
      join(pkg, "evals", "basic.eval.json"),
      JSON.stringify({
        format: 1,
        name: "basic",
        cases: [{ name: "c1", tool: "echo", input: {}, expect: { rubric: "exact", value: "x" } }],
      }),
    );
    const sandboxDir = join(root, "sandbox");
    mkdirSync(sandboxDir, { recursive: true });
    return { pkg, sandboxDir, runtimeReadPaths: [join(root, "bun-bin")] };
  }

  return { PLANTED, writePackage };
}
