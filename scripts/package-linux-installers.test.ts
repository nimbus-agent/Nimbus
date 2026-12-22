import { describe, expect, test } from "bun:test";

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  linuxTest,
  REPO_ROOT,
  setupPackageLinuxInstallersTests,
} from "./package-linux-installers.test-helpers.ts";

const fixture = setupPackageLinuxInstallersTests();
const { runInstallerRaw } = fixture;

describe("AppRun", () => {
  /** An AppDir whose `nimbus` prints where it runs from and its arguments. */
  function makeAppDir(): { appRun: string; bin: string; cache: string } {
    const appDir = join(fixture.workDir, "AppDir");
    const bin = join(appDir, "usr", "bin");
    mkdirSync(bin, { recursive: true });
    for (const name of ["nimbus", "nimbus-gateway", "nimbus-sandbox-helper"]) {
      writeFileSync(join(bin, name), '#!/bin/sh\necho "$0 $*"\n', "utf8");
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(join(bin, "vec0.so"), "so", "utf8");
    writeFileSync(join(appDir, "build-id"), "1.2.3-abc", "utf8");
    const appRun = join(appDir, "AppRun");
    copyFileSync(join(REPO_ROOT, "scripts", "linux", "nimbus-headless.AppRun"), appRun);
    chmodSync(appRun, 0o755);
    return { appRun, bin, cache: join(fixture.workDir, "cache") };
  }

  const run = (appRun: string, cache: string, ...args: string[]) =>
    spawnSync(appRun, args, {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", XDG_CACHE_HOME: cache },
      windowsHide: true,
    });

  linuxTest("runs the CLI from a per-build copy that holds everything beside it", () => {
    const { appRun, cache } = makeAppDir();
    const copy = join(cache, "nimbus", "appimage", "1.2.3-abc");
    const r = run(appRun, cache, "start", "--x");
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`${join(copy, "nimbus")} start --x`);
    expect(r.stderr).toBe("");
    expect(readdirSync(copy).sort()).toEqual([
      "nimbus",
      "nimbus-gateway",
      "nimbus-sandbox-helper",
      "vec0.so",
    ]);
    expect(statSync(join(copy, "nimbus-sandbox-helper")).mode & 0o777).toBe(0o755);
    // No stage directory is left beside it.
    expect(readdirSync(join(cache, "nimbus", "appimage"))).toEqual(["1.2.3-abc"]);
  });

  linuxTest("copies once, so a second run uses the first copy", () => {
    const { appRun, bin, cache } = makeAppDir();
    run(appRun, cache);
    writeFileSync(join(bin, "nimbus"), "#!/bin/sh\necho changed\n", "utf8");
    const again = run(appRun, cache, "status");
    expect(again.stdout).not.toContain("changed");
    expect(again.stdout).toContain("status");
  });

  linuxTest("ignores a relative XDG_CACHE_HOME and uses $HOME/.cache", () => {
    const { appRun } = makeAppDir();
    const home = join(fixture.workDir, "home");
    mkdirSync(home, { recursive: true });
    const r = spawnSync(appRun, ["go"], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", XDG_CACHE_HOME: "relative/cache", HOME: home },
      windowsHide: true,
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(
      `${join(home, ".cache", "nimbus", "appimage", "1.2.3-abc", "nimbus")} go`,
    );
  });

  linuxTest("a copy that cannot be made says so, and still runs from the AppImage", () => {
    const { appRun, bin } = makeAppDir();
    const notADirectory = join(fixture.workDir, "a-file");
    writeFileSync(notADirectory, "", "utf8");
    const r = run(appRun, notADirectory, "--version");
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`${join(bin, "nimbus")} --version`);
    expect(r.stderr).toContain("a gateway started here stops when this command ends");
  });
});

test("a build with no helper fails: --sandbox-helper naming nothing", () => {
  const r = runInstallerRaw([
    "--skip-appimage",
    "--sandbox-helper",
    join(fixture.workDir, "no-such"),
  ]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("--sandbox-helper not found");
});

test("the packager has no way left to skip the helper", () => {
  const folder = join(REPO_ROOT, "scripts", "package-linux-installers");
  const source = [`${folder}.ts`, ...readdirSync(folder).map((name) => join(folder, name))]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  expect(source).toContain("nimbus-sandbox-helper");
  expect(source).not.toContain("skip-sandbox-helper");
  expect(source).not.toContain("setcap");
  expect(source).not.toContain("libcap");
  expect(source).not.toContain("cap_net_admin");
});

// Every package ships the helper, since a package without one hands a connector that declares a
// network the whole internet. The packager refuses a build with no helper, so a call only has to
// stay free of the old flag, which no longer exists.
test("every workflow call to the Linux packager ships the helper", () => {
  const dir = join(REPO_ROOT, ".github", "workflows");
  const calls: string[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
    const text = readFileSync(join(dir, name), "utf8");
    expect(text).not.toContain("--skip-sandbox-helper");
    // A trailing backslash continues the command onto the next line.
    const joined = text.replace(/\\\r?\n/g, " ");
    for (const line of joined.split(/\r?\n/)) {
      // A call is a `bun` command line: a path filter, a comment or a grep pattern is not one.
      if (!/^\s*bun\s.*(package-linux-installers\.ts|package:installers:linux)/.test(line))
        continue;
      calls.push(`${name}: ${line.trim()}`);
      // What the call is allowed to do about the helper. It may not name a helper of its own (that
      // flag is for tests, which pass a stub) or a `make` of its own, so what ships is what the
      // packager builds or the bundle carries. A call that names a bundle must be in a workflow
      // that puts the helper into that very bundle.
      expect(line).not.toMatch(/--sandbox-helper|--make\s/);
      const bundle = /--bundle\s+(\S+)/.exec(line)?.[1];
      if (bundle !== undefined) {
        expect(text).toContain(`${bundle}/nimbus-sandbox-helper`);
      }
    }
  }
  // At least the release and CI calls, so a rename of the call cannot make this pass vacuously.
  expect(calls.length).toBeGreaterThanOrEqual(2);
});

// `lister | grep -q` under `bash -eo pipefail` dies of SIGPIPE when grep exits on its match while the
// lister is still writing. A package of this size fails every time (5 of 5 on the Packaging job).
test("no workflow pipes a package listing into grep", () => {
  const dir = join(REPO_ROOT, ".github", "workflows");
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
    const text = readFileSync(join(dir, name), "utf8");
    expect(text).not.toMatch(/(?:dpkg-deb\s+-c|rpm\s+-qlp?|tar\s+-t\S*)\s[^\n|]*\|\s*grep/);
  }
});
