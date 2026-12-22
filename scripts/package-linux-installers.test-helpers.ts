import { afterEach, beforeEach, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const linuxTest = process.platform === "linux" ? test : test.skip;

export const REPO_ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1");

export const HELPER_FILE = "nimbus-sandbox-helper";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupPackageLinuxInstallersTests() {
  let workDir: string;

  let bundleDir: string;

  let outDir: string;

  let stubToolPath: string;

  let stubHelperPath: string;

  function makeStub(name: string, body: string): string {
    const p = join(workDir, name);
    writeFileSync(p, `#!/usr/bin/env bash\nset -e\n${body}\n`, "utf8");
    chmodSync(p, 0o755);
    return p;
  }

  function runInstaller(extraArgs: string[]) {
    return runInstallerRaw(["--sandbox-helper", stubHelperPath, ...extraArgs]);
  }

  function runInstallerRaw(extraArgs: string[]) {
    return spawnSync(
      process.execPath,
      [
        "scripts/package-linux-installers.ts",
        "--bundle",
        bundleDir,
        "--out",
        outDir,
        "--version",
        "0.1.0-rc1",
        ...extraArgs,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
  }

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "nimbus-pkg-linux-"));
    bundleDir = join(workDir, "bundle");
    outDir = join(workDir, "out");
    mkdirSync(bundleDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    writeFileSync(join(bundleDir, "nimbus-gateway"), "#!/bin/sh\necho gw\n", "utf8");
    writeFileSync(join(bundleDir, "nimbus"), "#!/bin/sh\necho cli\n", "utf8");
    chmodSync(join(bundleDir, "nimbus-gateway"), 0o755);
    chmodSync(join(bundleDir, "nimbus"), 0o755);

    stubToolPath = makeStub("stub-appimagetool", `OUT="$2"\nprintf 'AITS' > "$OUT"`);
    // Mode 644 on purpose: every layout must set 755 itself, not inherit it from the source.
    stubHelperPath = join(workDir, "stub-helper");
    writeFileSync(stubHelperPath, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(stubHelperPath, 0o644);
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  return {
    get workDir() {
      return workDir;
    },
    get bundleDir() {
      return bundleDir;
    },
    get outDir() {
      return outDir;
    },
    get stubToolPath() {
      return stubToolPath;
    },
    makeStub,
    runInstaller,
    runInstallerRaw,
  };
}
