/**
 * Phase 9 slice 3c: every file the desktop `.deb`/`.rpm` needs beyond Tauri's own layout, rendered
 * from code so the stager writes them into the git-ignored `packages/ui/src-tauri/binaries/linux/`.
 *
 * - The two `/usr/local/bin` wrappers, which run the bundled sidecars with the configuration slice
 *   2's supervisor gives them (R-WRAPPER).
 * - The per-target channel markers (`apt`, `yum`) for `/usr/lib/Nimbus/nimbus-channel` (R-MARKER).
 * - The deb maintainer scripts and the rpm scriptlets: refuse a newer `nimbus-headless`
 *   (R-PREINST), put the AppArmor profile back and stop the headless gateway after the upgrade
 *   (R-STOP), and stop Nimbus and drop the profile on removal only (R-UNINSTALL).
 * - The `--config` overlay with the versioned deb relations (R-DEB-REL, R-DEB-OVERLAY).
 *
 * The AppArmor blocks come from `doctor-bwrap.ts`, so the desktop and headless packages install
 * the same profile. Both imported modules load only `node:` builtins.
 */
import {
  bwrapApparmorInstallShell,
  bwrapApparmorRemoveShell,
} from "../../packages/cli/src/commands/doctor-bwrap.ts";
import { rpmVersion } from "../release/rpm-spec.ts";

export const LINUX_RESOURCE_DIR = "/usr/lib/Nimbus";
export const HEADLESS_PACKAGE = "nimbus-headless";
export const HEADLESS_GATEWAY_EXE = "/usr/lib/nimbus/bin/nimbus-gateway";
export const DESKTOP_APP_EXE = "/usr/bin/nimbus-desktop";
export const DESKTOP_GATEWAY_EXE = "/usr/bin/nimbus-gateway";

/** The version a package is built at: `tauri.conf.json`'s `.version`. It is pasted into shell and JSON. */
export const LINUX_PACKAGE_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** R-PREINST, exact. `<installed>` is filled by the shell at run time, `<V>` at render time. */
export const REFUSAL_TEMPLATE =
  "A newer Nimbus (<installed>) is installed. This package is <V>; install Nimbus <installed> or newer instead.";

export type LinuxPackagingFile = { name: string; content: string; mode: 0o755 | 0o644 };

function assertVersion(version: string): void {
  if (!LINUX_PACKAGE_VERSION_PATTERN.test(version)) {
    throw new Error(
      `linux-packaging: version ${JSON.stringify(version)} does not match ${LINUX_PACKAGE_VERSION_PATTERN}`,
    );
  }
}

/** The refusal line as a shell `echo` argument body; `installedVar` is a shell variable name. */
function refusal(installedVar: string, version: string): string {
  return REFUSAL_TEMPLATE.replaceAll("<installed>", `$${installedVar}`).replaceAll("<V>", version);
}

/**
 * The environment the wrappers give the CLI and gateway: the same keys and removals as the
 * supervisor's `cli_env` and `CLI_ENV_REMOVED` (`packages/ui/src-tauri/src/sidecar.rs`), which a
 * test holds equal. An inherited `NIMBUS_DISTRIBUTION_CHANNEL` would override the package's marker.
 */
export const WRAPPER_ENV: Readonly<Record<string, string>> = {
  NIMBUS_SIDECAR_DIR: LINUX_RESOURCE_DIR,
  NIMBUS_GATEWAY_EXECUTABLE: DESKTOP_GATEWAY_EXE,
};
export const WRAPPER_ENV_REMOVED: readonly string[] = ["NIMBUS_DISTRIBUTION_CHANNEL"];

/** A short wrapper that runs `/usr/bin/<target>` as the desktop's supervisor would (R-WRAPPER). */
export function renderCliWrapper(target: "nimbus" | "nimbus-gateway"): string {
  return [
    "#!/bin/sh",
    ...Object.entries(WRAPPER_ENV).map(([k, v]) => `export ${k}=${v}`),
    ...WRAPPER_ENV_REMOVED.map((k) => `unset ${k}`),
    `exec /usr/bin/${target} "$@"`,
    "",
  ].join("\n");
}

/**
 * `nimbus_stop_exes EXE…`: for each absolute path in order, stop every process whose
 * `/proc/<pid>/exe` is that path (or that path deleted, as apt leaves a replaced binary): SIGTERM,
 * up to 10 one-second polls, then SIGKILL to the survivors. Prints one line when it stopped
 * anything. It never fails, so it cannot fail the script around it. POSIX: no `local`, so every
 * variable carries the `nimbus_` prefix.
 *
 * `nimbus_pid_is_exe PID EXE` is the one matcher. It first requires the pid's root directory to be
 * the host's (`/proc/PID/root -ef /`): `/proc/PID/exe` names the path as the process's own root
 * sees it, so a Nimbus gateway inside a container or chroot on this host would otherwise match.
 * `-ef` (same device and inode) is in dash's and bash's `test`. The script runs as root, so a pid
 * is re-checked in every poll and right before SIGKILL: once its exe is no longer EXE (our process
 * exited and the pid was reused), it counts as gone and is never signalled again.
 */
export function stopExesShell(): string {
  return [
    "nimbus_pid_is_exe() {",
    '    [ "/proc/$1/root" -ef / ] || return 1',
    '    nimbus_target=$(readlink "/proc/$1/exe" 2>/dev/null) || return 1',
    '    [ "$nimbus_target" = "$2" ] || [ "$nimbus_target" = "$2 (deleted)" ]',
    "}",
    "nimbus_stop_exes() {",
    '    for nimbus_exe in "$@"; do',
    '        nimbus_pids=""',
    "        for nimbus_link in /proc/[0-9]*/exe; do",
    `            nimbus_pid=\${nimbus_link#/proc/}`,
    `            nimbus_pid=\${nimbus_pid%/exe}`,
    '            if nimbus_pid_is_exe "$nimbus_pid" "$nimbus_exe"; then',
    '                nimbus_pids="$nimbus_pids $nimbus_pid"',
    "            fi",
    "        done",
    '        [ -n "$nimbus_pids" ] || continue',
    "        nimbus_n=0",
    "        for nimbus_pid in $nimbus_pids; do",
    "            nimbus_n=$((nimbus_n + 1))",
    '            kill -TERM "$nimbus_pid" 2>/dev/null || true',
    "        done",
    "        nimbus_i=0",
    '        while [ "$nimbus_i" -lt 10 ]; do',
    '            nimbus_left=""',
    "            for nimbus_pid in $nimbus_pids; do",
    '                if kill -0 "$nimbus_pid" 2>/dev/null && nimbus_pid_is_exe "$nimbus_pid" "$nimbus_exe"; then',
    '                    nimbus_left="$nimbus_left $nimbus_pid"',
    "                fi",
    "            done",
    '            nimbus_pids="$nimbus_left"',
    '            [ -n "$nimbus_pids" ] || break',
    "            sleep 1 || true",
    "            nimbus_i=$((nimbus_i + 1))",
    "        done",
    "        for nimbus_pid in $nimbus_pids; do",
    '            if nimbus_pid_is_exe "$nimbus_pid" "$nimbus_exe"; then',
    '                kill -KILL "$nimbus_pid" 2>/dev/null || true',
    "            fi",
    "        done",
    '        echo "Stopped $nimbus_n running Nimbus process(es) from $nimbus_exe."',
    "    done",
    "    return 0",
    "}",
    "",
  ].join("\n");
}

/**
 * `nimbus_version_gt A B`: 0 when A sorts strictly after B under GNU `sort -V` (which orders `~`
 * before the end of a version, as rpm does), 1 otherwise, equal versions included.
 */
export function versionGtShell(): string {
  return [
    "nimbus_version_gt() {",
    '    [ "$1" != "$2" ] || return 1',
    String.raw`    [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1)" = "$1" ]`,
    "}",
    "",
  ].join("\n");
}

/** `#!/bin/sh`, `set -e`, the shared functions, the body, `exit 0`. */
function script(functions: readonly string[], body: string): string {
  return [
    "#!/bin/sh",
    "set -e",
    ...functions.map((f) => f.trimEnd()),
    body.trimEnd(),
    "exit 0",
    "",
  ].join("\n");
}

/** Run the deb arm body only for these `$1` values; any other argument falls through to `exit 0`. */
function debCase(pattern: string, armBody: string): string {
  return ['case "$1" in', `    ${pattern})`, armBody.trimEnd(), "        ;;", "esac", ""].join(
    "\n",
  );
}

/** Run the rpm body only when `$1` (the count of instances left after the transaction) is 0. */
function rpmOnErase(body: string): string {
  return ['if [ "$1" -eq 0 ]; then', body.trimEnd(), "fi", ""].join("\n");
}

/** R-PREINST, deb: refuse only an installed `nimbus-headless` newer than this package. */
export function renderDebPreinst(version: string): string {
  assertVersion(version);
  const arm = [
    `        installed=$(dpkg-query -W -f='\${db:Status-Status} \${Version}' ${HEADLESS_PACKAGE} 2>/dev/null) || installed=""`,
    '        case "$installed" in',
    '            "installed "*)',
    `                v="\${installed#installed }"`,
    `                if dpkg --compare-versions "$v" gt "${version}"; then`,
    `                    echo "${refusal("v", version)}" >&2`,
    "                    exit 1",
    "                fi",
    "                ;;",
    "        esac",
  ].join("\n");
  return script([], debCase("install|upgrade", arm));
}

/** Put the AppArmor profile back (headless's `postrm` removed it), then stop the headless gateway. */
export function renderDebPostinst(): string {
  return script(
    [stopExesShell()],
    `${bwrapApparmorInstallShell(false)}${stopCall(HEADLESS_GATEWAY_EXE)}`,
  );
}

/**
 * One `nimbus_stop_exes` call. `|| true` keeps it from failing the script, and as the left side
 * of an `||` list it also runs with `set -e` off, so no step inside the function can abort.
 */
function stopCall(...exes: readonly string[]): string {
  return `nimbus_stop_exes ${exes.join(" ")} || true\n`;
}

/** R-UNINSTALL: stop the app first (so it cannot restart the gateway), then the gateway. */
export function renderDebPrerm(): string {
  const arm = `        ${stopCall(DESKTOP_APP_EXE, DESKTOP_GATEWAY_EXE)}`;
  return script([stopExesShell()], debCase("remove", arm));
}

/**
 * Indent every non-empty line of a shell block by `n` spaces. Leading blanks mean nothing to the
 * shell, and the shared `doctor-bwrap.ts` blocks hold no heredoc, so behaviour is unchanged.
 */
function indentShell(block: string, n: number): string {
  if (block.includes("<<")) throw new Error("linux-packaging: refusing to indent a heredoc");
  const pad = " ".repeat(n);
  return block
    .split("\n")
    .map((l) => (l === "" ? l : pad + l))
    .join("\n");
}

/** Only on remove and purge: an upgrade also runs postrm, and must keep the profile. */
export function renderDebPostrm(): string {
  return script([], debCase("remove|purge", indentShell(bwrapApparmorRemoveShell(false), 8)));
}

/**
 * R-PREINST, rpm: `rpm -q` counts only when it exits 0 (when nothing is installed it prints "not
 * installed" to stdout and exits 1). One version per line, so two installed versions never
 * concatenate; the highest is kept and compared with `sort -V` in rpm's order.
 */
export function renderRpmPre(version: string): string {
  assertVersion(version);
  const rpmV = rpmVersion(version);
  const body = [
    String.raw`installed=$(rpm -q --qf '%{VERSION}\n' ${HEADLESS_PACKAGE} 2>/dev/null) || installed=""`,
    String.raw`installed=$(printf '%s\n' "$installed" | sort -V | tail -n 1) || installed=""`,
    `if [ -n "$installed" ] && nimbus_version_gt "$installed" "${rpmV}"; then`,
    `    echo "${refusal("installed", rpmV)}" >&2`,
    "    exit 1",
    "fi",
  ].join("\n");
  return script([versionGtShell()], body);
}

/** Same as the deb postinst: nothing in it is dpkg-specific. */
export function renderRpmPost(): string {
  return renderDebPostinst();
}

/** `$1` is 0 on erase, 1 or more on upgrade: stop only on erase. */
export function renderRpmPreun(): string {
  return script(
    [stopExesShell()],
    rpmOnErase(`    ${stopCall(DESKTOP_APP_EXE, DESKTOP_GATEWAY_EXE)}`),
  );
}

/** `$1` is 0 on erase, 1 or more on upgrade: remove the profile only on erase. */
export function renderRpmPostun(): string {
  return script([], rpmOnErase(indentShell(bwrapApparmorRemoveShell(false), 4)));
}

/** The `tauri build --config` overlay with the versioned deb relations (R-DEB-REL). */
export function renderPackagesOverlay(version: string): string {
  assertVersion(version);
  const overlay = {
    bundle: {
      linux: {
        deb: {
          provides: [`${HEADLESS_PACKAGE} (= ${version})`],
          conflicts: [`${HEADLESS_PACKAGE} (<= ${version})`],
          replaces: [`${HEADLESS_PACKAGE} (<= ${version})`],
        },
      },
    },
  };
  return `${JSON.stringify(overlay, null, 2)}\n`;
}

/** Every generated file, by name relative to `binaries/linux/`, in staging order. */
export function linuxPackagingFiles(version: string): LinuxPackagingFile[] {
  assertVersion(version);
  return [
    { name: "nimbus", content: renderCliWrapper("nimbus"), mode: 0o755 },
    { name: "nimbus-gateway", content: renderCliWrapper("nimbus-gateway"), mode: 0o755 },
    // No trailing newline, like the existing `binaries/nimbus-channel` marker.
    { name: "nimbus-channel-apt", content: "apt", mode: 0o644 },
    { name: "nimbus-channel-yum", content: "yum", mode: 0o644 },
    // deb copies each script into DEBIAN/ at 0755; rpm reads its scriptlets as strings.
    { name: "deb-preinst", content: renderDebPreinst(version), mode: 0o755 },
    { name: "deb-postinst", content: renderDebPostinst(), mode: 0o755 },
    { name: "deb-prerm", content: renderDebPrerm(), mode: 0o755 },
    { name: "deb-postrm", content: renderDebPostrm(), mode: 0o755 },
    { name: "rpm-pre", content: renderRpmPre(version), mode: 0o644 },
    { name: "rpm-post", content: renderRpmPost(), mode: 0o644 },
    { name: "rpm-preun", content: renderRpmPreun(), mode: 0o644 },
    { name: "rpm-postun", content: renderRpmPostun(), mode: 0o644 },
    { name: "packages.conf.json", content: renderPackagesOverlay(version), mode: 0o644 },
  ];
}
