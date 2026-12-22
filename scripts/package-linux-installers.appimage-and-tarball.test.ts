import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HELPER_FILE,
  linuxTest,
  setupPackageLinuxInstallersTests,
} from "./package-linux-installers.test-helpers.ts";

const fixture = setupPackageLinuxInstallersTests();
const { makeStub, runInstaller, runInstallerRaw } = fixture;

linuxTest("produces tarball with expected name", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  expect(existsSync(join(fixture.outDir, "nimbus-headless-linux-amd64-v0.1.0-rc1.tar.gz"))).toBe(
    true,
  );
});

linuxTest("produces .AppImage with stubbed appimagetool", () => {
  const r = runInstaller(["--appimagetool", fixture.stubToolPath]);
  expect(r.status).toBe(0);
  const appImage = join(fixture.outDir, "nimbus-headless-0.1.0-rc1-x86_64.AppImage");
  expect(existsSync(appImage)).toBe(true);
  const head = readFileSync(appImage).subarray(0, 4).toString();
  expect(head).toBe("AITS");
});

linuxTest("populates AppDir with AppRun, .desktop, icon, and binaries before invoking tool", () => {
  const listingPath = join(fixture.workDir, "appdir-listing.txt");
  const recordingStub = makeStub(
    "recording-stub",
    `APPDIR="$1"\n(cd "$APPDIR" && find . -type f | sort) > "${listingPath}"\nprintf 'AITS' > "$2"`,
  );

  const r = runInstaller(["--appimagetool", recordingStub]);
  expect(r.status).toBe(0);

  const listing = readFileSync(listingPath, "utf8");
  expect(listing).toContain("./AppRun");
  expect(listing).toContain("./nimbus-headless.desktop");
  expect(listing).toContain("./nimbus-headless.png");
  expect(listing).toContain("./usr/bin/nimbus");
  expect(listing).toContain("./usr/bin/nimbus-gateway");
  expect(listing).toContain("./usr/share/applications/nimbus-headless.desktop");
});

linuxTest("the AppDir names its build, so AppRun gives each build its own copy", () => {
  const idPath = join(fixture.workDir, "captured-build-id");
  const recordingStub = makeStub(
    "build-id-stub",
    `cp "$1/build-id" "${idPath}"\nprintf 'AITS' > "$2"`,
  );
  expect(runInstaller(["--appimagetool", recordingStub]).status).toBe(0);
  expect(readFileSync(idPath, "utf8")).toMatch(/^0\.1\.0-rc1-[0-9a-f]{16}$/);
});

linuxTest("substitutes {{VERSION}} placeholder in desktop entry", () => {
  const desktopOut = join(fixture.workDir, "captured.desktop");
  const recordingStub = makeStub(
    "desktop-recording-stub",
    `APPDIR="$1"\ncp "$APPDIR/nimbus-headless.desktop" "${desktopOut}"\nprintf 'AITS' > "$2"`,
  );

  runInstaller(["--appimagetool", recordingStub]);

  const desktop = readFileSync(desktopOut, "utf8");
  expect(desktop).toContain("X-AppImage-Version=0.1.0-rc1");
  expect(desktop).not.toContain("{{VERSION}}");
});

linuxTest("tarball contains install.sh and uninstall.sh", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  const tarballPath = join(fixture.outDir, "nimbus-headless-linux-amd64-v0.1.0-rc1.tar.gz");
  expect(existsSync(tarballPath)).toBe(true);
  const tarList = spawnSync("/usr/bin/tar", ["-tzf", tarballPath], {
    encoding: "utf8",
  });
  expect(tarList.status).toBe(0);
  expect(tarList.stdout).toContain("install.sh");
  expect(tarList.stdout).toContain("uninstall.sh");
});

linuxTest("AppImage output dir contains sibling install.sh and uninstall.sh", () => {
  const r = runInstaller(["--appimagetool", fixture.stubToolPath]);
  expect(r.status).toBe(0);
  expect(existsSync(join(fixture.outDir, "install.sh"))).toBe(true);
  expect(existsSync(join(fixture.outDir, "uninstall.sh"))).toBe(true);
});

linuxTest("tarball linux-postinstall.sh prints bwrap pre-check banner", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  const tarballPath = join(fixture.outDir, "nimbus-headless-linux-amd64-v0.1.0-rc1.tar.gz");
  expect(existsSync(tarballPath)).toBe(true);
  const extractDir = join(fixture.workDir, "tar-extract");
  mkdirSync(extractDir, { recursive: true });
  const x = spawnSync("/usr/bin/tar", ["-xzf", tarballPath, "-C", extractDir], {
    encoding: "utf8",
  });
  expect(x.status).toBe(0);
  const postScript = readFileSync(join(extractDir, "linux-postinstall.sh"), "utf8");
  expect(postScript).toContain("command -v bwrap");
  expect(postScript).toContain("sudo apt install bubblewrap");
  expect(postScript).toContain("sudo dnf install bubblewrap");
  expect(postScript).toContain("sudo pacman -S bubblewrap");
});

linuxTest(
  "tarball linux-postinstall.sh installs the bubblewrap AppArmor profile through sudo",
  () => {
    const r = runInstaller(["--skip-appimage"]);
    expect(r.status).toBe(0);
    const extractDir = join(fixture.workDir, "tar-extract");
    mkdirSync(extractDir, { recursive: true });
    const tarballPath = join(fixture.outDir, "nimbus-headless-linux-amd64-v0.1.0-rc1.tar.gz");
    const x = spawnSync("/usr/bin/tar", ["-xzf", tarballPath, "-C", extractDir], {
      encoding: "utf8",
    });
    expect(x.status).toBe(0);
    const postScript = readFileSync(join(extractDir, "linux-postinstall.sh"), "utf8");
    expect(postScript).toContain("sudo apparmor_parser -r /etc/apparmor.d/nimbus-bwrap");
    const syntax = spawnSync("/bin/sh", ["-n", join(extractDir, "linux-postinstall.sh")], {
      encoding: "utf8",
    });
    expect(syntax.status).toBe(0);
  },
);

linuxTest("tarball ships the helper at mode 755, and its post-install sets no capability", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  const tarballPath = join(fixture.outDir, "nimbus-headless-linux-amd64-v0.1.0-rc1.tar.gz");
  const tarList = spawnSync("/usr/bin/tar", ["-tvzf", tarballPath], { encoding: "utf8" });
  expect(tarList.status).toBe(0);
  expect(tarList.stdout).toMatch(/-rwxr-xr-x .* bin\/nimbus-sandbox-helper\n/);
  const extractDir = join(fixture.workDir, "tar-extract");
  mkdirSync(extractDir, { recursive: true });
  const x = spawnSync("/usr/bin/tar", ["-xzf", tarballPath, "-C", extractDir], {
    encoding: "utf8",
  });
  expect(x.status).toBe(0);
  const postScript = readFileSync(join(extractDir, "linux-postinstall.sh"), "utf8");
  expect(postScript).not.toContain("setcap");
  expect(postScript).not.toContain("libcap");
  // The AppArmor block stays: without it nothing sandboxed starts on current Ubuntu.
  expect(postScript).toContain("apparmor_parser -r");
  const readme = readFileSync(join(extractDir, "README.txt"), "utf8");
  expect(readme).not.toContain("setcap");
  expect(readme).not.toContain("cap_net_admin");
});

linuxTest(
  "install.sh puts the tarball's helper beside the gateway, and uninstall.sh removes it",
  () => {
    const r = runInstaller(["--skip-appimage"]);
    expect(r.status).toBe(0);
    const extractDir = join(fixture.workDir, "tar-extract");
    mkdirSync(extractDir, { recursive: true });
    const tarballPath = join(fixture.outDir, "nimbus-headless-linux-amd64-v0.1.0-rc1.tar.gz");
    expect(spawnSync("/usr/bin/tar", ["-xzf", tarballPath, "-C", extractDir]).status).toBe(0);
    const home = join(fixture.workDir, "home");
    mkdirSync(home);
    const env = { PATH: "/usr/bin:/bin", HOME: home };
    const installed = spawnSync("/bin/sh", [join(extractDir, "install.sh"), "--yes"], {
      env,
      encoding: "utf8",
    });
    expect(installed.status).toBe(0);
    const helper = join(home, ".local", "bin", HELPER_FILE);
    expect(statSync(helper).mode & 0o7777).toBe(0o755);
    expect(existsSync(join(home, ".local", "bin", "nimbus-gateway"))).toBe(true);
    const removed = spawnSync("/bin/sh", [join(extractDir, "uninstall.sh"), "--yes"], {
      env,
      encoding: "utf8",
    });
    expect(removed.status).toBe(0);
    expect(existsSync(helper)).toBe(false);
  },
);

linuxTest("AppImage carries the helper beside the gateway at mode 755", () => {
  const listingPath = join(fixture.workDir, "appdir-modes.txt");
  const recordingStub = makeStub(
    "mode-recording-stub",
    `APPDIR="$1"\n(cd "$APPDIR" && find usr/bin -type f -printf '%m %p\\n' | sort -k2) > "${listingPath}"\nprintf 'AITS' > "$2"`,
  );
  const r = runInstaller(["--appimagetool", recordingStub]);
  expect(r.status).toBe(0);
  const listing = readFileSync(listingPath, "utf8");
  expect(listing).toContain("755 usr/bin/nimbus-gateway");
  expect(listing).toContain("755 usr/bin/nimbus-sandbox-helper");
});

linuxTest("a helper the bundle carries is used, with nothing built", () => {
  writeFileSync(join(fixture.bundleDir, HELPER_FILE), "#!/bin/sh\necho bundled\n", "utf8");
  const failingMake = makeStub("make-must-not-run", "exit 1");
  const r = runInstallerRaw(["--skip-appimage", "--make", failingMake]);
  expect(r.status).toBe(0);
});

linuxTest("a build with no helper fails: make fails, and nothing is packaged", () => {
  const failingMake = makeStub("failing-make", "exit 1");
  const r = runInstallerRaw(["--skip-appimage", "--make", failingMake]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("could not build nimbus-sandbox-helper");
  expect(existsSync(join(fixture.outDir, "nimbus-headless_0.1.0-rc1_amd64.deb"))).toBe(false);
});
