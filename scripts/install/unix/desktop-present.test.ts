/**
 * Phase 9 slice 3d, R-REVERSE: the headless installers refuse to install over the desktop app.
 * Without it, `install.sh`'s `cp` follows `~/.local/bin/nimbus` into the app bundle and writes an
 * older binary INTO `Nimbus.app`. Also the receipt fix in `uninstall-nimbus.sh` (R-RECEIPT, F13).
 *
 * Every case runs in a temp HOME with `NIMBUS_SYSTEM_APPS_DIR` inside the temp dir, so a Mac with
 * a real `Nimbus.app` cannot change a result. No real `installer`, `pkgutil` or `/Applications`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DESKTOP_MESSAGE,
  extractPkgScript,
  HOST_PATH,
  INSTALL_SH,
  installerEnv,
  makeBundleExe,
  makeShFixture,
  PKG_BUILDER,
  removeShFixtures,
  runSh,
  SH_TEST_TIMEOUT_MS,
  type ShFixture,
  UNINSTALL_SH,
  writeExecutable,
} from "./sh-fixture.ts";

const isWindows = process.platform === "win32";
const RC_FILES = [".zshrc", ".bash_profile", ".bashrc", ".profile"];

afterAll(removeShFixtures);

function install(f: ShFixture, args: string[]) {
  return runSh(join(f.stage, "install.sh"), args, installerEnv(f));
}

function expectNoRcFile(home: string) {
  for (const rc of RC_FILES) expect(existsSync(join(home, rc))).toBe(false);
}

const MISSING_APP_HINT = "  (it points to a missing app; remove it to continue)";

/** A dangling `~/.local/bin/nimbus` into a deleted bundle (review M4); returns the link. */
async function danglingLink(f: ShFixture): Promise<string> {
  await mkdir(f.localBin, { recursive: true });
  const link = join(f.localBin, "nimbus");
  await symlink(join(f.home, "Gone", "Nimbus.app", "Contents", "MacOS", "nimbus"), link);
  return link;
}

/** The ways the desktop app can be present; each returns the bundle file that must not change. */
const PRESENT: Record<string, (f: ShFixture) => Promise<string>> = {
  "~/.local/bin/nimbus links into an app bundle": async (f) => {
    const exe = await makeBundleExe(join(f.home, "Apps", "Nimbus.app"), "nimbus", "ORIGINAL");
    await mkdir(f.localBin, { recursive: true });
    await symlink(exe, join(f.localBin, "nimbus"));
    return exe;
  },
  // Review I9: only the gateway link, into a bundle in a subfolder, through a RELATIVE target.
  "only nimbus-gateway links (relatively) into a bundle": async (f) => {
    const bundle = join(f.home, "Apps", "Tools", "Nimbus.app");
    const exe = await makeBundleExe(bundle, "nimbus-gateway", "ORIGINAL");
    await mkdir(f.localBin, { recursive: true });
    const rel = join(
      "..",
      "..",
      "Apps",
      "Tools",
      "Nimbus.app",
      "Contents",
      "MacOS",
      "nimbus-gateway",
    );
    await symlink(rel, join(f.localBin, "nimbus-gateway"));
    return exe;
  },
  "Nimbus.app is in the system Applications dir": (f) =>
    makeBundleExe(join(f.apps, "Nimbus.app"), "nimbus-gateway", "ORIGINAL"),
  "Nimbus.app is in ~/Applications": (f) =>
    makeBundleExe(join(f.home, "Applications", "Nimbus.app"), "nimbus-gateway", "ORIGINAL"),
};

describe.skipIf(isWindows)("install.sh refuses to install over the desktop app (R-REVERSE)", () => {
  for (const [name, setup] of Object.entries(PRESENT)) {
    test(
      `install.sh refuses when ${name}`,
      async () => {
        const f = await makeShFixture(true);
        const bundleFile = await setup(f);
        const r = install(f, ["--yes", "--local"]);
        expect(r.stderr).toContain(DESKTOP_MESSAGE);
        expect(r.stderr).not.toContain(MISSING_APP_HINT);
        expect(r.exitCode).toBe(1);
        expect(readFileSync(bundleFile, "utf8")).toBe("ORIGINAL");
        expectNoRcFile(f.home);
        if (name.includes("Applications")) expect(existsSync(f.localBin)).toBe(false);
      },
      SH_TEST_TIMEOUT_MS,
    );
  }

  test(
    "install.sh refuses over a dangling app link and says to remove it",
    async () => {
      const f = await makeShFixture(true);
      const link = await danglingLink(f);
      const r = install(f, ["--yes", "--local"]);
      expect(r.stderr).toContain(`${DESKTOP_MESSAGE}\n  Found: ${link}\n${MISSING_APP_HINT}\n`);
      expect(r.exitCode).toBe(1);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    },
    SH_TEST_TIMEOUT_MS,
  );

  test(
    "install.sh refuses with --dry-run too, local and remote, before any download",
    async () => {
      const local = await makeShFixture(true);
      await PRESENT["Nimbus.app is in the system Applications dir"]?.(local);
      const l = install(local, ["--yes", "--local", "--dry-run"]);
      expect(l.stderr).toContain(DESKTOP_MESSAGE);
      expect(l.exitCode).toBe(1);

      // No binaries beside the script: remote mode. The base URL is unroutable.
      const remote = await makeShFixture(false);
      await PRESENT["Nimbus.app is in the system Applications dir"]?.(remote);
      const r = install(remote, ["--dry-run", "--from-release", "2.2.0"]);
      expect(r.stderr).toContain(DESKTOP_MESSAGE);
      expect(r.stdout).not.toContain("Would download");
      expect(r.exitCode).toBe(1);
    },
    SH_TEST_TIMEOUT_MS,
  );

  test(
    "install.sh installs normally with no desktop app",
    async () => {
      const f = await makeShFixture(true);
      const r = install(f, ["--yes", "--local"]);
      expect(r.stderr).not.toContain(DESKTOP_MESSAGE);
      expect(r.exitCode).toBe(0);
      expect(lstatSync(join(f.localBin, "nimbus")).isFile()).toBe(true);
      const rc = process.platform === "darwin" ? ".zshrc" : ".profile";
      expect(readFileSync(join(f.home, rc), "utf8")).toContain("# >>> nimbus PATH >>>");
    },
    SH_TEST_TIMEOUT_MS,
  );

  test.skipIf(process.platform !== "darwin")(
    "install.sh on macOS: a zsh user with no rc file gets .zshrc; with only .bashrc, both",
    async () => {
      const none = await makeShFixture(true);
      expect(install(none, ["--yes", "--local"]).exitCode).toBe(0);
      expect(readFileSync(join(none.home, ".zshrc"), "utf8")).toContain("# >>> nimbus PATH >>>");
      expect(existsSync(join(none.home, ".profile"))).toBe(false);

      const bash = await makeShFixture(true);
      await writeFile(join(bash.home, ".bashrc"), "alias x=y\n");
      expect(install(bash, ["--yes", "--local"]).exitCode).toBe(0);
      for (const rc of [".zshrc", ".bashrc"]) {
        expect(readFileSync(join(bash.home, rc), "utf8")).toContain("# >>> nimbus PATH >>>");
      }
    },
    SH_TEST_TIMEOUT_MS,
  );
});

describe.skipIf(isWindows)("the .pkg preinstall refuses to install over the desktop app", () => {
  const preinstall = () => extractPkgScript(readFileSync(PKG_BUILDER, "utf8"), "preinstall");

  for (const [name, setup] of Object.entries(PRESENT)) {
    test(
      `preinstall exits 1 when ${name}`,
      async () => {
        const f = await makeShFixture(false);
        const bundleFile = await setup(f);
        await writeFile(join(f.stage, "preinstall"), preinstall());
        const r = runSh(join(f.stage, "preinstall"), [], installerEnv(f));
        expect(r.stderr).toContain(DESKTOP_MESSAGE);
        expect(r.stderr).not.toContain(MISSING_APP_HINT);
        expect(r.exitCode).toBe(1);
        expect(readFileSync(bundleFile, "utf8")).toBe("ORIGINAL");
      },
      SH_TEST_TIMEOUT_MS,
    );
  }

  test(
    "preinstall refuses over a dangling app link and says to remove it",
    async () => {
      const f = await makeShFixture(false);
      const link = await danglingLink(f);
      await writeFile(join(f.stage, "preinstall"), preinstall());
      const r = runSh(join(f.stage, "preinstall"), [], installerEnv(f));
      expect(r.stderr).toContain(`${DESKTOP_MESSAGE}\n  Found: ${link}\n${MISSING_APP_HINT}\n`);
      expect(r.exitCode).toBe(1);
    },
    SH_TEST_TIMEOUT_MS,
  );

  test(
    "preinstall exits 0 without the app, even beside a .pkg install's wrappers",
    async () => {
      const f = await makeShFixture(false);
      await mkdir(f.localBin, { recursive: true });
      await writeExecutable(join(f.localBin, "nimbus"), "#!/bin/sh\nexec x\n");
      // A symlink that is not into an app bundle is not the app.
      await symlink(join(f.stage, "install.sh"), join(f.localBin, "nimbus-gateway"));
      await writeFile(join(f.stage, "preinstall"), preinstall());
      const r = runSh(join(f.stage, "preinstall"), [], installerEnv(f));
      expect(r.stderr).toBe("");
      expect(r.exitCode).toBe(0);
    },
    SH_TEST_TIMEOUT_MS,
  );
});

describe("the refusal's wiring (source)", () => {
  const builder = readFileSync(PKG_BUILDER, "utf8");
  const installSh = readFileSync(INSTALL_SH, "utf8");

  test("package-macos-installer.sh writes an executable preinstall and passes --scripts", () => {
    const preinstall = extractPkgScript(builder, "preinstall");
    expect(preinstall.startsWith("#!/bin/sh\n")).toBe(true);
    expect(preinstall).toContain(DESKTOP_MESSAGE);
    expect(preinstall).toContain("for name in nimbus nimbus-gateway; do");
    expect(preinstall).toContain(`"\${SYSTEM_APPS_DIR}" "\${HOME}/Applications"`);
    expect(preinstall).toContain("exit 1");
    expect(builder).toContain(`chmod 0755 "\${SCRIPTS}/preinstall"`);
    expect(builder).toContain('--scripts "$SCRIPTS"');
    // Review C2: the preinstall is the only enforced check; no Installer JavaScript.
    const dist = readFileSync(join("scripts", "macos", "distribution.xml"), "utf8");
    expect(dist).not.toContain("installation-check");
    expect(dist).not.toContain("<script");
  });

  test("install.sh checks before NEED_FETCH and again just before the first file is installed", () => {
    const call = "if desktop_app_present; then refuse_over_desktop_app; fi";
    const first = installSh.indexOf(call);
    const second = installSh.indexOf(call, first + 1);
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(installSh.indexOf("NEED_FETCH=0"));
    expect(second).toBeGreaterThan(installSh.indexOf("Overwrite? [y/N]"));
    expect(second).toBeLessThan(installSh.indexOf('install_file "$NIMBUS_SRC"'));
    expect(installSh).toContain(`SYSTEM_APPS_DIR="\${NIMBUS_SYSTEM_APPS_DIR:-/Applications}"`);
  });
});

/** uninstall-nimbus.sh in the fixture's HOME with a logging fake `pkgutil` first on PATH. */
async function uninstall(f: ShFixture) {
  const source = readFileSync(UNINSTALL_SH, "utf8");
  // The fake is found only through PATH: an absolute pkgutil would reach the real one.
  expect(source).not.toMatch(/\/pkgutil/);
  const fakeBin = join(f.work, "fake-bin");
  await mkdir(fakeBin, { recursive: true });
  const log = join(f.work, "pkgutil.log");
  await writeExecutable(join(fakeBin, "pkgutil"), `#!/bin/sh\necho "$*" >> '${log}'\nexit 0\n`);
  const r = runSh(UNINSTALL_SH, [], installerEnv(f, { PATH: `${fakeBin}:${HOST_PATH}` }));
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { ...r, calls };
}

const BLOCK_LF =
  '# >>> nimbus PATH >>>\nexport PATH="/x/.local/bin:$PATH"\n# <<< nimbus PATH <<<\n';

/** A .pkg install's leftovers: payload dir, the uninstaller, and wrappers for `wrappers`. */
async function pkgLeftovers(f: ShFixture, wrappers: string[]) {
  await mkdir(join(f.home, ".local", "nimbus", "bin"), { recursive: true });
  await writeFile(join(f.home, ".local", "nimbus", "bin", "nimbus"), "payload");
  await mkdir(f.localBin, { recursive: true });
  await writeExecutable(join(f.localBin, "uninstall-nimbus"), "#!/bin/sh\n");
  for (const w of wrappers) await writeExecutable(join(f.localBin, w), "#!/bin/sh\nexec x\n");
}

describe.skipIf(isWindows)("uninstall-nimbus.sh", () => {
  test(
    "it forgets under --volume $HOME and under / even when the first succeeds (F13)",
    async () => {
      expect(readFileSync(UNINSTALL_SH, "utf8")).toContain(
        'pkgutil --volume "$HOME" --forget dev.nimbus.headless',
      );
      const f = await makeShFixture(false);
      await writeFile(join(f.home, ".zshrc"), "alias x=y\n");
      const r = await uninstall(f);
      expect(r.exitCode).toBe(0);
      expect(r.calls).toEqual([
        `--volume ${f.home} --forget dev.nimbus.headless`,
        "--forget dev.nimbus.headless",
      ]);
      expect(await readdir(f.home)).toEqual([".zshrc"]);
    },
    SH_TEST_TIMEOUT_MS,
  );

  // Review I1: the desktop app's links and the PATH block they need survive the old uninstaller.
  const LINKED: Array<[string, string, string]> = [
    ["~/.local/bin/nimbus links into an app bundle", "nimbus", "nimbus-gateway"],
    ["only nimbus-gateway links (relatively) into a bundle", "nimbus-gateway", "nimbus"],
  ];
  for (const [setupName, linked, wrapper] of LINKED) {
    test(
      `it keeps the desktop app's link and PATH block when ${setupName}`,
      async () => {
        const f = await makeShFixture(false);
        const bundleFile = await PRESENT[setupName]?.(f);
        await pkgLeftovers(f, [wrapper]);
        const zshrc = `alias x=y\n${BLOCK_LF}`;
        await writeFile(join(f.home, ".zshrc"), zshrc);
        const r = await uninstall(f);
        expect(r.exitCode).toBe(0);
        const link = join(f.localBin, linked);
        expect(r.stdout).toContain(`Left ${link}: it links into the Nimbus desktop app.`);
        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(readFileSync(bundleFile ?? "", "utf8")).toBe("ORIGINAL");
        expect(readFileSync(join(f.home, ".zshrc"), "utf8")).toBe(zshrc);
        expect(existsSync(join(f.localBin, wrapper))).toBe(false);
        expect(existsSync(join(f.localBin, "uninstall-nimbus"))).toBe(false);
        expect(existsSync(join(f.home, ".local", "nimbus"))).toBe(false);
        expect(r.calls.length).toBe(2);
      },
      SH_TEST_TIMEOUT_MS,
    );
  }

  test(
    "with no app link it removes everything, and strips a CRLF block as well as an LF one (M1)",
    async () => {
      const f = await makeShFixture(false);
      await pkgLeftovers(f, ["nimbus", "nimbus-gateway"]);
      const crlf = BLOCK_LF.replaceAll("\n", "\r\n");
      await writeFile(join(f.home, ".zshrc"), `alias x=y\r\n${crlf}alias z=w\r\n`);
      await writeFile(join(f.home, ".bashrc"), `alias x=y\n${BLOCK_LF}alias z=w\n`);
      const r = await uninstall(f);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).not.toContain("Left ");
      expect(readFileSync(join(f.home, ".zshrc"), "utf8")).toBe("alias x=y\r\nalias z=w\r\n");
      expect(readFileSync(join(f.home, ".bashrc"), "utf8")).toBe("alias x=y\nalias z=w\n");
      expect(await readdir(f.localBin)).toEqual([]);
      expect(existsSync(join(f.home, ".local", "nimbus"))).toBe(false);
    },
    SH_TEST_TIMEOUT_MS,
  );
});
