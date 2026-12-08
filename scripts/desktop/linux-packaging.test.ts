import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  bwrapApparmorInstallShell,
  bwrapApparmorRemoveShell,
} from "../../packages/cli/src/commands/doctor-bwrap.ts";
import {
  linuxPackagingFiles,
  REFUSAL_TEMPLATE,
  renderCliWrapper,
  renderDebPostinst,
  renderDebPostrm,
  renderDebPreinst,
  renderDebPrerm,
  renderPackagesOverlay,
  renderRpmPost,
  renderRpmPostun,
  renderRpmPre,
  renderRpmPreun,
  stopExesShell,
  versionGtShell,
  WRAPPER_ENV,
  WRAPPER_ENV_REMOVED,
} from "./linux-packaging.ts";

const STOP_HEADLESS = "nimbus_stop_exes /usr/lib/nimbus/bin/nimbus-gateway";
const STOP_DESKTOP = "nimbus_stop_exes /usr/bin/nimbus-desktop /usr/bin/nimbus-gateway";
const STOP_DEF = "nimbus_stop_exes() {";
const PID_IS_EXE_DEF = "nimbus_pid_is_exe() {";

/** Every non-empty line of `block` prefixed with `n` spaces. */
function indent(block: string, n: number): string {
  const pad = " ".repeat(n);
  return block
    .split("\n")
    .map((l) => (l === "" ? l : pad + l))
    .join("\n");
}

function allScripts(): Record<string, string> {
  return {
    "deb-preinst": renderDebPreinst("12.4.0"),
    "deb-postinst": renderDebPostinst(),
    "deb-prerm": renderDebPrerm(),
    "deb-postrm": renderDebPostrm(),
    "rpm-pre": renderRpmPre("12.4.0-rc.1"),
    "rpm-post": renderRpmPost(),
    "rpm-preun": renderRpmPreun(),
    "rpm-postun": renderRpmPostun(),
  };
}

/** The body of the one `case "$1" in` arm whose pattern is `pattern`, or null. */
function caseArm(script: string, pattern: string): string | null {
  const escaped = pattern.replaceAll("|", String.raw`\|`);
  const re = new RegExp(String.raw`case "\$1" in\n\s*${escaped}\)\n([\s\S]*?)\n\s*;;\nesac\n`);
  const m = re.exec(script);
  return m ? (m[1] ?? null) : null;
}

/**
 * The body of the `if [ "$1" -eq 0 ]; then … fi` block that closes the script (its `fi` is the
 * one right before `exit 0`, so a nested `fi` inside the body does not end it), or null.
 */
function eqZeroBlock(script: string): string | null {
  const m = /^if \[ "\$1" -eq 0 \]; then\n([\s\S]*)\nfi\nexit 0\n$/m.exec(script);
  return m ? (m[1] ?? null) : null;
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-linux-packaging-"));
  tempDirs.push(dir);
  return dir;
}

describe("linux packaging renderers", () => {
  test("wrappers set the sidecar dir and exec the sidecar", () => {
    for (const target of ["nimbus", "nimbus-gateway"] as const) {
      const wrapper = renderCliWrapper(target);
      expect(wrapper).toBe(
        `${[
          "#!/bin/sh",
          "export NIMBUS_SIDECAR_DIR=/usr/lib/Nimbus",
          "export NIMBUS_GATEWAY_EXECUTABLE=/usr/bin/nimbus-gateway",
          "unset NIMBUS_DISTRIBUTION_CHANNEL",
          `exec /usr/bin/${target} "$@"`,
        ].join("\n")}\n`,
      );
      expect(wrapper).not.toContain("export NIMBUS_DISTRIBUTION_CHANNEL");
      expect(wrapper).not.toContain("NIMBUS_UPDATER_DISABLE");
    }
  });

  test("wrappers set and remove exactly what the supervisor's cli_env does", () => {
    const rs = readFileSync(
      join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "src", "sidecar.rs"),
      "utf8",
    );
    const envFn = /pub fn cli_env\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(rs)?.[1] ?? "";
    const setKeys = [...envFn.matchAll(/"(NIMBUS_[A-Z_]+)"/g)].map((m) => m[1] ?? "").sort();
    const removedDecl = /pub const CLI_ENV_REMOVED: \[&str; \d+\] = \[([^\]]*)\];/.exec(rs)?.[1];
    const removed = [...(removedDecl ?? "").matchAll(/"([A-Z_]+)"/g)].map((m) => m[1] ?? "").sort();
    expect(setKeys).toEqual(["NIMBUS_GATEWAY_EXECUTABLE", "NIMBUS_SIDECAR_DIR"]);
    expect(removed.length).toBeGreaterThan(0);
    expect(Object.keys(WRAPPER_ENV).sort()).toEqual(setKeys);
    expect([...WRAPPER_ENV_REMOVED].sort()).toEqual(removed);
    const wrapper = renderCliWrapper("nimbus");
    for (const k of setKeys) expect(wrapper).toContain(`export ${k}=`);
    for (const k of removed) expect(wrapper).toContain(`\nunset ${k}\n`);
  });

  test("deb postinst reinstalls the AppArmor profile and stops the headless gateway", () => {
    const script = renderDebPostinst();
    const install = script.indexOf(bwrapApparmorInstallShell(false));
    const stop = script.indexOf(STOP_HEADLESS);
    expect(install).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(install);
    expect(script).not.toContain('case "$1"');
    // The stop call is a top-level statement, not inside any gate, and can never fail the script.
    expect(script).toMatch(/^nimbus_stop_exes \/usr\/lib\/nimbus\/bin\/nimbus-gateway \|\| true$/m);
  });

  test("every stop call ends in || true", () => {
    for (const s of [renderDebPostinst(), renderDebPrerm(), renderRpmPost(), renderRpmPreun()]) {
      const calls = s.split("\n").filter((l) => /^\s*nimbus_stop_exes \//.test(l));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.endsWith(" || true")).toBe(true);
    }
  });

  test("deb postrm removes the profile only on remove or purge", () => {
    const script = renderDebPostrm();
    // The shared block, indented into the arm (shell ignores leading blanks; no heredoc inside).
    expect(bwrapApparmorRemoveShell(false)).not.toContain("<<");
    const removal = indent(bwrapApparmorRemoveShell(false), 8);
    expect(count(script, removal)).toBe(1);
    const arm = caseArm(script, "remove|purge");
    expect(arm).not.toBeNull();
    expect(arm).toBe(removal.trimEnd());
    // No other arm: `upgrade` (and anything else) falls through the case and reaches `exit 0`.
    expect(count(script, ";;")).toBe(1);
    expect(script).not.toContain("upgrade");
    expect(script).not.toMatch(/^\s*\*\)/m);
  });

  test("deb prerm stops only on remove", () => {
    const script = renderDebPrerm();
    const arm = caseArm(script, "remove");
    expect(arm).not.toBeNull();
    expect(arm).toContain(STOP_DESKTOP);
    expect(count(script, "nimbus_stop_exes /")).toBe(1);
    expect(count(script, ";;")).toBe(1);
    // The app stops before the gateway, so the supervisor cannot restart it.
    const desktopAt = arm?.indexOf("/usr/bin/nimbus-desktop") ?? -1;
    const gatewayAt = arm?.indexOf("/usr/bin/nimbus-gateway") ?? -1;
    expect(desktopAt).toBeGreaterThan(0);
    expect(gatewayAt).toBeGreaterThan(desktopAt);
  });

  test("rpm scriptlets gate on $1", () => {
    const preun = renderRpmPreun();
    const preunBlock = eqZeroBlock(preun);
    expect(preunBlock).toContain(STOP_DESKTOP);
    expect(count(preun, "nimbus_stop_exes /")).toBe(1);

    const postun = renderRpmPostun();
    const removal = indent(bwrapApparmorRemoveShell(false), 4);
    const postunBlock = eqZeroBlock(postun);
    expect(postunBlock).toBe(removal.trimEnd());
    expect(count(postun, removal)).toBe(1);

    // Nothing in the postinst is dpkg-specific, so %post is the same script.
    expect(renderRpmPost()).toBe(renderDebPostinst());
    expect(renderRpmPost()).not.toMatch(/dpkg|configure/);
  });

  test("preinst refuses only a newer headless", () => {
    const deb = renderDebPreinst("12.4.0");
    expect(deb).toContain(`dpkg-query -W -f='\${db:Status-Status} \${Version}' nimbus-headless`);
    expect(deb).toContain("dpkg --compare-versions");
    expect(deb).toContain(" gt ");
    expect(deb).toContain(
      "A newer Nimbus ($v) is installed. This package is 12.4.0; install Nimbus $v or newer instead.",
    );
    expect(deb).toContain("exit 1");

    const rpm = renderRpmPre("12.4.0-rc.1");
    // One version per line, so two installed versions never concatenate; the highest is kept.
    expect(rpm).toContain(String.raw`rpm -q --qf '%{VERSION}\n' nimbus-headless 2>/dev/null`);
    expect(rpm).toContain(
      String.raw`installed=$(printf '%s\n' "$installed" | sort -V | tail -n 1) || installed=""`,
    );
    expect(rpm.indexOf("rpm -q")).toBeLessThan(rpm.indexOf("| sort -V | tail -n 1) ||"));
    expect(rpm).toContain("This package is 12.4.0~rc.1;");
    expect(rpm).toContain(
      "A newer Nimbus ($installed) is installed. This package is 12.4.0~rc.1; install Nimbus $installed or newer instead.",
    );
    expect(rpm).toContain("exit 1");

    expect(REFUSAL_TEMPLATE).toBe(
      "A newer Nimbus (<installed>) is installed. This package is <V>; install Nimbus <installed> or newer instead.",
    );
  });

  test("preinst probes never trip set -e", () => {
    const deb = renderDebPreinst("12.4.0");
    const rpm = renderRpmPre("12.4.0");
    for (const script of [deb, rpm]) {
      const query = script.split("\n").filter((l) => /installed=\$\((dpkg-query|rpm -q)/.test(l));
      expect(query).toHaveLength(1);
      expect(query[0]).toMatch(/\) \|\| installed=""$/m);
      expect(query[0]).toContain("2>/dev/null");
      const comparisons = script
        .split("\n")
        .filter((l) => /--compare-versions|nimbus_version_gt\b/.test(l) && !l.includes("() {"));
      expect(comparisons.length).toBeGreaterThan(0);
      for (const line of comparisons) {
        expect(line).toMatch(/^\s*if .*(--compare-versions|nimbus_version_gt)/);
      }
    }
    expect(rpm).toContain(
      'if [ -n "$installed" ] && nimbus_version_gt "$installed" "12.4.0"; then',
    );
    const arm = caseArm(deb, "install|upgrade");
    expect(arm).not.toBeNull();
    expect(arm).toContain("dpkg-query");
    expect(arm).toContain("exit 1");
    expect(count(deb, "exit 1")).toBe(1);
  });

  test("overlay carries the versioned deb relations", () => {
    const text = renderPackagesOverlay("12.4.0");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "bundle"');
    expect(JSON.parse(text)).toEqual({
      bundle: {
        linux: {
          deb: {
            provides: ["nimbus-headless (= 12.4.0)"],
            conflicts: ["nimbus-headless (<= 12.4.0)"],
            replaces: ["nimbus-headless (<= 12.4.0)"],
          },
        },
      },
    });
  });

  test("files: names, modes, markers", () => {
    const files = linuxPackagingFiles("12.4.0");
    expect(files.map((f) => f.name)).toEqual([
      "nimbus",
      "nimbus-gateway",
      "nimbus-channel-apt",
      "nimbus-channel-yum",
      "deb-preinst",
      "deb-postinst",
      "deb-prerm",
      "deb-postrm",
      "rpm-pre",
      "rpm-post",
      "rpm-preun",
      "rpm-postun",
      "packages.conf.json",
    ]);
    const byName = new Map(files.map((f) => [f.name, f]));
    expect(byName.get("nimbus-channel-apt")?.content).toBe("apt");
    expect(byName.get("nimbus-channel-yum")?.content).toBe("yum");
    expect(byName.get("nimbus")?.content).toBe(renderCliWrapper("nimbus"));
    expect(byName.get("deb-preinst")?.content).toBe(renderDebPreinst("12.4.0"));
    expect(byName.get("rpm-pre")?.content).toBe(renderRpmPre("12.4.0"));
    expect(byName.get("packages.conf.json")?.content).toBe(renderPackagesOverlay("12.4.0"));
    for (const f of files) {
      const executable =
        f.name === "nimbus" || f.name === "nimbus-gateway" || f.name.startsWith("deb-");
      expect(f.mode).toBe(executable ? 0o755 : 0o644);
    }
    expect(() => linuxPackagingFiles("banana")).toThrow();
    expect(() => linuxPackagingFiles("v12.4.0")).toThrow();
    // A version is pasted into shell and JSON, so anything outside the pattern is refused.
    expect(() => renderDebPreinst('12.4.0"; rm -rf /; "')).toThrow();
    expect(() => renderRpmPre("12.4.0 ")).toThrow();
    expect(() => renderPackagesOverlay("12.4")).toThrow();
  });

  // It sends real signals, so it is never executed in a unit test; the CI smoke runs it.
  test("stop function by source only", () => {
    const fn = stopExesShell();
    expect(fn.startsWith(PID_IS_EXE_DEF)).toBe(true);
    expect(count(fn, STOP_DEF)).toBe(1);
    expect(fn).toContain("/proc/[0-9]*/exe");
    // One matcher: the pid's exe link is the path, or the path deleted (apt removed the binary).
    const helper = fn.slice(0, fn.indexOf(STOP_DEF));
    // A process in a container or chroot on this host reports its exe as ITS root sees it, so the
    // host-root check comes first, before the exe link is read at all.
    expect(helper.split("\n")[1]).toBe('    [ "/proc/$1/root" -ef / ] || return 1');
    expect(helper).toContain('nimbus_target=$(readlink "/proc/$1/exe" 2>/dev/null) || return 1');
    expect(helper).toContain(
      '[ "$nimbus_target" = "$2" ] || [ "$nimbus_target" = "$2 (deleted)" ]',
    );
    const body = fn.slice(fn.indexOf(STOP_DEF));
    // Used to collect the pids, in every poll, and right before SIGKILL: a pid that now runs
    // another exe (reused after our process exited) counts as gone and is never signalled.
    expect(count(body, 'nimbus_pid_is_exe "$nimbus_pid" "$nimbus_exe"')).toBe(3);
    expect(body).toContain(
      'if kill -0 "$nimbus_pid" 2>/dev/null && nimbus_pid_is_exe "$nimbus_pid" "$nimbus_exe"; then',
    );
    const killLine = body.indexOf("kill -KILL");
    const lastCheck = body.lastIndexOf('if nimbus_pid_is_exe "$nimbus_pid" "$nimbus_exe"; then');
    expect(lastCheck).toBeGreaterThan(body.indexOf("sleep 1"));
    expect(killLine).toBeGreaterThan(lastCheck);
    expect(body.slice(lastCheck, killLine)).not.toContain("done");

    const term = fn.indexOf("kill -TERM");
    const poll = fn.indexOf("kill -0");
    const hard = fn.indexOf("kill -KILL");
    expect(term).toBeGreaterThan(0);
    expect(poll).toBeGreaterThan(term);
    expect(hard).toBeGreaterThan(poll);
    // At most 10 iterations of `sleep 1` around the `kill -0` poll.
    expect(fn).toContain('while [ "$nimbus_i" -lt 10 ]; do');
    expect(count(fn, "sleep 1")).toBe(1);
    const loop = fn.slice(fn.indexOf("while "), fn.indexOf("done", fn.indexOf("sleep 1")));
    expect(loop).toContain("kill -0");
    expect(loop).toContain("sleep 1");
    expect(loop).toContain("nimbus_i=$((nimbus_i + 1))");

    // A signal that cannot be sent never fails the script.
    for (const line of fn.split("\n").filter((l) => /kill -(TERM|KILL)/.test(l))) {
      expect(line.trimEnd().endsWith("2>/dev/null || true")).toBe(true);
    }
    // `kill -0` is the poll's probe: its status is the answer, so it is only ever an `if`
    // condition (where `set -e` does not apply) and never swallowed with `|| true`.
    for (const line of fn.split("\n").filter((l) => l.includes("kill -0"))) {
      expect(line).toMatch(/^\s*if kill -0 "\$nimbus_pid" 2>\/dev\/null && nimbus_pid_is_exe /);
    }
    expect(count(fn, "kill ")).toBe(3);
    expect(fn).toContain('echo "Stopped $nimbus_n running Nimbus process(es) from $nimbus_exe."');

    const scripts = allScripts();
    for (const name of ["deb-postinst", "deb-prerm", "rpm-post", "rpm-preun"]) {
      expect(count(scripts[name] ?? "", STOP_DEF)).toBe(1);
      expect(scripts[name]).toContain(fn);
    }
    for (const name of ["deb-preinst", "deb-postrm", "rpm-pre", "rpm-postun"]) {
      expect(scripts[name]).not.toContain(STOP_DEF);
    }
  });

  test("every script is POSIX", () => {
    for (const [name, script] of Object.entries(allScripts())) {
      expect({ name, ok: script.startsWith("#!/bin/sh\nset -e\n") }).toEqual({ name, ok: true });
      expect(script.endsWith("exit 0\n")).toBe(true);
      expect(script).not.toContain("local ");
      expect(script).not.toContain("[[");
      expect(script).not.toMatch(/(^|\s)function /m);
      expect(script).not.toContain("$'");
      expect(script).not.toMatch(/\$HOME|\/home|~\//);
    }
  });

  test.skipIf(process.platform === "win32")("sh -n accepts every rendered script", () => {
    const dir = tempDir();
    const scripts: Record<string, string> = {
      ...allScripts(),
      nimbus: renderCliWrapper("nimbus"),
      "nimbus-gateway": renderCliWrapper("nimbus-gateway"),
    };
    for (const [name, script] of Object.entries(scripts)) {
      const path = join(dir, name);
      writeFileSync(path, script, "utf8");
      const r = spawnSync("/bin/sh", ["-n", path], { encoding: "utf8" });
      expect({ name, status: r.status, stderr: r.stderr }).toEqual({ name, status: 0, stderr: "" });
    }
  });

  test.skipIf(process.platform !== "linux")(
    "nimbus_version_gt orders versions as GNU sort -V does",
    () => {
      // Self-validating: on Linux the scripts rely on GNU coreutils' `sort -V`; fail, never skip.
      const version = spawnSync("sort", ["--version"], { encoding: "utf8" });
      expect(version.stdout).toContain("GNU coreutils");
      const sorted = spawnSync("sort", ["-V"], { input: "1.10\n1.9\n", encoding: "utf8" });
      expect(sorted.stdout).toBe("1.9\n1.10\n");

      const gt = (a: string, b: string): number | null =>
        spawnSync("/bin/sh", ["-c", `${versionGtShell()}\nnimbus_version_gt "$1" "$2"`, "sh", a, b])
          .status;
      expect(gt("13.0.0", "12.99.99")).toBe(0);
      expect(gt("12.3.0", "12.3.0")).toBe(1);
      expect(gt("12.3.0", "12.10.0")).toBe(1);
      expect(gt("12.4.0", "12.4.0~rc.1")).toBe(0);
      expect(gt("99.0.0", "12.3.0")).toBe(0);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "deb preinst passes when nimbus-headless is absent",
    () => {
      // Stub dpkg tools on a temp PATH: impossible inputs that touch no package database.
      const run = (dpkgQuery: string, dpkg: string) => {
        const dir = tempDir();
        const stubs = join(dir, "bin");
        mkdirSync(stubs);
        for (const [name, body] of [
          ["dpkg-query", dpkgQuery],
          ["dpkg", dpkg],
        ] as const) {
          writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`, "utf8");
          chmodSync(join(stubs, name), 0o755);
        }
        const script = join(dir, "preinst");
        writeFileSync(script, renderDebPreinst("12.4.0"), "utf8");
        return spawnSync("/bin/sh", [script, "install"], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${stubs}${delimiter}${process.env["PATH"] ?? ""}` },
        });
      };

      const absent = run("exit 1", "exit 1");
      expect({ status: absent.status, stderr: absent.stderr }).toEqual({ status: 0, stderr: "" });

      const newer = run(
        'printf "installed 99.0.0"',
        '[ "$1" = "--compare-versions" ] && [ "$2" = "99.0.0" ] && [ "$3" = "gt" ] && [ "$4" = "12.4.0" ] && exit 0\nexit 1',
      );
      expect(newer.status).toBe(1);
      expect(`${newer.stdout}${newer.stderr}`).toContain(
        "A newer Nimbus (99.0.0) is installed. This package is 12.4.0; install Nimbus 99.0.0 or newer instead.",
      );
    },
  );

  test.skipIf(process.platform !== "linux")(
    "rpm %pre keeps the highest of several installed versions",
    () => {
      // A stub `rpm` on a temp PATH: impossible inputs that touch no package database.
      const run = (rpmBody: string) => {
        const dir = tempDir();
        const stubs = join(dir, "bin");
        mkdirSync(stubs);
        writeFileSync(join(stubs, "rpm"), `#!/bin/sh\n${rpmBody}\n`, "utf8");
        chmodSync(join(stubs, "rpm"), 0o755);
        const script = join(dir, "pre");
        writeFileSync(script, renderRpmPre("12.4.0"), "utf8");
        return spawnSync("/bin/sh", [script, "1"], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${stubs}${delimiter}${process.env["PATH"] ?? ""}` },
        });
      };

      // rpm -q prints "not installed" to stdout and exits 1: that output must not count.
      const absent = run('echo "package nimbus-headless is not installed"\nexit 1');
      expect({ status: absent.status, stderr: absent.stderr }).toEqual({ status: 0, stderr: "" });

      // Two installed versions, older first: the newer one is compared, not "12.0.099.0.0".
      const two = run(String.raw`printf '12.0.0\n99.0.0\n'`);
      expect(two.status).toBe(1);
      expect(two.stderr).toContain(
        "A newer Nimbus (99.0.0) is installed. This package is 12.4.0; install Nimbus 99.0.0 or newer instead.",
      );

      const older = run(String.raw`printf '12.3.0\n11.0.0\n'`);
      expect({ status: older.status, stderr: older.stderr }).toEqual({ status: 0, stderr: "" });
    },
  );
});
