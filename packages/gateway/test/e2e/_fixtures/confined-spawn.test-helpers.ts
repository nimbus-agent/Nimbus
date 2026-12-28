// What a gateway e2e test that spawns a sandboxed child needs: the repo paths, the sandbox
// precondition probe, the Windows helper placement and a bounded subprocess run.

import { copyFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createSandboxRunner } from "../../../src/platform/sandbox/sandbox-runner.ts";

export const RUNNER = join(import.meta.dir, "gateway-runner.ts");
export const REPO = resolve(import.meta.dir, "..", "..", "..", "..", "..");
export const CLI_ENTRY = join(REPO, "packages", "cli", "src", "index.ts");
export const IS_CI = process.env["CI"] === "true";

/** The helper CI (and `bun run build:sandbox-helper:win32`) builds in this checkout. */
const WIN_BUILT_HELPER = join(
  import.meta.dir,
  "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe",
);

/**
 * Whether this platform's sandbox can confine a no-network policy here. On Windows the probe is
 * pointed at the checkout's own helper for its construction only, then the env is put back: the
 * variable is process-global and `platform/sandbox/win32.test.ts` asserts on its default.
 */
export async function canConfineNoNetwork(probeId: string): Promise<boolean> {
  const prior = process.env["NIMBUS_SANDBOX_HELPER_PATH"];
  if (process.platform === "win32" && prior === undefined) {
    process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_BUILT_HELPER;
  }
  try {
    const runner = await createSandboxRunner();
    return (
      runner.canConfine({
        id: probeId,
        permissions: { network: [], filesystem: { read: [], write: [] } },
      }) === null
    );
  } catch {
    return false;
  } finally {
    if (prior === undefined) delete process.env["NIMBUS_SANDBOX_HELPER_PATH"];
  }
}

/**
 * A sandboxed child is spawned through `wrapServerSpec`'s `__nimbus-sandbox` re-exec, whose env is
 * built by `extensionProcessEnv` (I1) and so never carries `NIMBUS_SANDBOX_HELPER_PATH`: the
 * re-exec'd wrapper resolves the helper next to `process.execPath` — the same `bun.exe` the test, the
 * gateway and the wrapper all run under. Exactly as `tool-run.e2e.test.ts` does, the checkout's
 * helper is copied there for the calling file's lifetime only (that directory is shared, real state)
 * and removed afterwards — and only if this call put it there.
 */
export function installDefaultHelper(): () => void {
  if (process.platform !== "win32") return () => {};
  const defaultHelper = join(dirname(process.execPath), "nimbus-sandbox-helper.exe");
  if (existsSync(defaultHelper) || !existsSync(WIN_BUILT_HELPER)) return () => {};
  copyFileSync(WIN_BUILT_HELPER, defaultHelper);
  return () => {
    try {
      rmSync(defaultHelper, { force: true });
    } catch {
      /* best-effort -- a locked file here must not mask the test's real outcome */
    }
  };
}

/**
 * The nearest `node_modules/<pkg>` at or above `from`, the way Node resolution walks up. Not a
 * fixed directory: the isolated layout puts the CLI's dependencies under `packages/cli/node_modules`,
 * the hoisted one (the Windows PR leg, so `node_modules` can be cached) puts them at the repo root.
 */
export function installedPackageDir(pkg: string, from: string): string {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", ...pkg.split("/"));
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) throw new Error(`${pkg} is not installed at or above ${from}`);
  }
}

export async function run(
  argv: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}
