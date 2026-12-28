import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HELPER_FILE,
  linuxTest,
  setupPackageLinuxInstallersTests,
} from "./package-linux-installers.test-helpers.ts";

const fixture = setupPackageLinuxInstallersTests();
const { makeStub, runInstaller } = fixture;

/** Shell for an rpmbuild stub: reads the spec path and where the package goes from its arguments. */
const RPMBUILD_STUB_ARGS = `for a in "$@"; do
  case "$a" in
    "_rpmdir "*) dir="\${a#_rpmdir }" ;;
    "_rpmfilename "*) name="\${a#_rpmfilename }" ;;
    *.spec) spec="$a" ;;
  esac
done
`;
const RPMBUILD_STUB_OUTPUT = `printf 'RPM' > "$dir/$name"`;

linuxTest("produces .deb with expected name", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  expect(existsSync(join(fixture.outDir, "nimbus-headless_0.1.0-rc1_amd64.deb"))).toBe(true);
});

linuxTest(".deb DEBIAN/control depends on bubblewrap, and on no libcap", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  const debPath = join(fixture.outDir, "nimbus-headless_0.1.0-rc1_amd64.deb");
  expect(existsSync(debPath)).toBe(true);
  const info = spawnSync("/usr/bin/dpkg-deb", ["-I", debPath], { encoding: "utf8" });
  expect(info.status).toBe(0);
  expect(info.stdout).toMatch(/Depends:\s*bubblewrap\n/);
  expect(info.stdout).not.toContain("libcap");
  expect(info.stdout).not.toContain("cap_net_admin");
});

linuxTest(".deb ships the helper at mode 755, and no script of it sets a capability", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  const debPath = join(fixture.outDir, "nimbus-headless_0.1.0-rc1_amd64.deb");
  const ctrlDir = join(fixture.workDir, "deb-ctrl");
  mkdirSync(ctrlDir, { recursive: true });
  const extract = spawnSync("/usr/bin/dpkg-deb", ["-e", debPath, ctrlDir], { encoding: "utf8" });
  expect(extract.status).toBe(0);
  for (const script of ["postinst", "postrm"]) {
    expect(readFileSync(join(ctrlDir, script), "utf8")).not.toContain("setcap");
  }
  const contents = spawnSync("/usr/bin/dpkg-deb", ["-c", debPath], { encoding: "utf8" });
  expect(contents.status).toBe(0);
  expect(contents.stdout).toMatch(
    /-rwxr-xr-x \S+ +\d+ .*\.\/usr\/lib\/nimbus\/bin\/nimbus-sandbox-helper\n/,
  );
});

linuxTest(
  ".deb installs the bubblewrap AppArmor profile, and removes it only on remove or purge",
  () => {
    const r = runInstaller(["--skip-appimage"]);
    expect(r.status).toBe(0);
    const ctrlDir = join(fixture.workDir, "deb-ctrl");
    mkdirSync(ctrlDir, { recursive: true });
    const debPath = join(fixture.outDir, "nimbus-headless_0.1.0-rc1_amd64.deb");
    const extract = spawnSync("/usr/bin/dpkg-deb", ["-e", debPath, ctrlDir], { encoding: "utf8" });
    expect(extract.status).toBe(0);
    const postinst = readFileSync(join(ctrlDir, "postinst"), "utf8");
    expect(postinst).toContain("apparmor_parser -r /etc/apparmor.d/nimbus-bwrap");
    // Printed on an upgrade only, and as an instruction: dpkg does not restart a gateway.
    expect(postinst).toContain('= "configure" ] && [ -n "$');
    expect(postinst).toContain("restart it: nimbus stop, then nimbus start");
    expect(postinst).not.toContain("sudo apparmor_parser");
    const postrm = readFileSync(join(ctrlDir, "postrm"), "utf8");
    expect(postrm).toContain("remove|purge)");
    expect(postrm).toContain("apparmor_parser -R /etc/apparmor.d/nimbus-bwrap");
    for (const script of [postinst, postrm]) {
      const syntax = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
      expect(syntax.status).toBe(0);
    }
  },
);

linuxTest(".rpm ships the helper at mode 755, with no install script and no libcap", () => {
  const capture = join(fixture.workDir, "captured.spec");
  const modeCapture = join(fixture.workDir, "captured-helper-mode");
  const rpmbuildStub = makeStub(
    "helper-recording-rpmbuild",
    `spec=""\n${RPMBUILD_STUB_ARGS}` +
      `cp "$spec" "${capture}"\nstat -c %a "$(dirname "$spec")/bin/${HELPER_FILE}" > "${modeCapture}"\n` +
      RPMBUILD_STUB_OUTPUT,
  );
  const r = runInstaller(["--skip-appimage", "--rpm", "--rpmbuild", rpmbuildStub]);
  expect(r.status).toBe(0);
  const spec = readFileSync(capture, "utf8");
  expect(spec).toContain("%attr(0755,root,root) /usr/lib/nimbus/bin/nimbus-sandbox-helper");
  expect(spec).not.toContain("libcap");
  expect(spec).not.toContain("%post");
  expect(readFileSync(modeCapture, "utf8").trim()).toBe("755");
});

linuxTest(".deb wrappers stamp the apt channel + disable the self-updater", () => {
  const r = runInstaller(["--skip-appimage"]);
  expect(r.status).toBe(0);
  const debPath = join(fixture.outDir, "nimbus-headless_0.1.0-rc1_amd64.deb");
  const extractDir = join(fixture.workDir, "deb-data");
  mkdirSync(extractDir, { recursive: true });
  const x = spawnSync("/usr/bin/dpkg-deb", ["-x", debPath, extractDir], { encoding: "utf8" });
  expect(x.status).toBe(0);
  const wrapper = readFileSync(join(extractDir, "usr/local/bin/nimbus"), "utf8");
  expect(wrapper).toContain("NIMBUS_DISTRIBUTION_CHANNEL=apt");
  expect(wrapper).toContain("NIMBUS_UPDATER_DISABLE=1");
});

linuxTest("--rpm renders a spec and invokes the rpmbuild binary (stubbed)", () => {
  const argvLog = join(fixture.workDir, "rpmbuild-argv.txt");
  const rpmbuildStub = makeStub(
    "stub-rpmbuild",
    `printf '%s\\n' "$@" > "${argvLog}"\n${RPMBUILD_STUB_ARGS}${RPMBUILD_STUB_OUTPUT}`,
  );
  const r = runInstaller(["--skip-appimage", "--rpm", "--rpmbuild", rpmbuildStub]);
  expect(r.status).toBe(0);
  const rpmPath = join(fixture.outDir, "nimbus-headless-0.1.0-rc1-x86_64.rpm");
  expect(existsSync(rpmPath)).toBe(true);
  expect(readFileSync(rpmPath).subarray(0, 3).toString()).toBe("RPM");
  const argv = readFileSync(argvLog, "utf8");
  expect(argv).toContain("-bb");
  expect(argv).toContain("x86_64");
});

linuxTest("--rpm fails when rpmbuild reports success but wrote no package", () => {
  const rpmbuildStub = makeStub("no-output-rpmbuild", "exit 0");
  const r = runInstaller(["--skip-appimage", "--rpm", "--rpmbuild", rpmbuildStub]);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("rpmbuild failed");
});

linuxTest("rpm wrappers stamp the yum channel + disable the self-updater", () => {
  const wrapperOut = join(fixture.workDir, "captured-nimbus-wrapper");
  // The stub runs while buildRpm's temp stage still exists; copy the staged
  // wrapper out (the spec lives at <stage>/nimbus-headless.spec, wrappers at <stage>/wrappers/)
  // because buildRpm rmSync's the stage on success before the test could read it.
  const rpmbuildStub = makeStub(
    "spec-recording-rpmbuild",
    `spec=""\n${RPMBUILD_STUB_ARGS}cp "$(dirname "$spec")/wrappers/nimbus" "${wrapperOut}"\n${RPMBUILD_STUB_OUTPUT}`,
  );
  const r = runInstaller(["--skip-appimage", "--rpm", "--rpmbuild", rpmbuildStub]);
  expect(r.status).toBe(0);
  const wrapper = readFileSync(wrapperOut, "utf8");
  expect(wrapper).toContain("NIMBUS_DISTRIBUTION_CHANNEL=yum");
  expect(wrapper).toContain("NIMBUS_UPDATER_DISABLE=1");
});
