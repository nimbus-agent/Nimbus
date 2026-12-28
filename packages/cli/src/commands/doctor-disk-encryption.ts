import { existsSync } from "node:fs";
import { platform } from "node:os";
import { posix, win32 } from "node:path";

/**
 * `nimbus doctor`'s disk-encryption line: is the volume that holds the data folder encrypted?
 *
 * The answer is one of three. "Could not tell" never counts as encrypted, and no answer comes from
 * a guess: on Windows without admin rights the only readable source is the undocumented shell
 * property File Explorer uses for its drive padlock, and it is trusted only for "encrypted" (owner
 * ruling 2026-12-21). Every probe runs without admin rights; on Windows an elevated run reads the
 * documented `Get-BitLockerVolume` instead.
 */

export interface DiskEncryptionRun {
  readonly code: number | null;
  readonly stdout: string;
}

export interface DiskEncryptionDeps {
  readonly os: NodeJS.Platform;
  /** Runs a command with a timeout; never throws (a failure is a non-zero or null code). */
  readonly run: (cmd: readonly string[]) => DiskEncryptionRun;
  readonly exists: (path: string) => boolean;
}

export type DiskEncryptionVerdict =
  | { readonly kind: "encrypted"; readonly volume: string; readonly mechanism: string }
  | { readonly kind: "not_encrypted"; readonly volume: string; readonly fix: string }
  | {
      readonly kind: "unknown";
      readonly volume: string;
      readonly reason: string;
      readonly check: string;
    };

const PROBE_TIMEOUT_MS = 10_000;

/** Explorer's `System.Volume.BitLockerProtection` values that mean BitLocker is on. */
const SHELL_PROTECTED_VALUES = new Set(["1", "3", "5"]);

const WINDOWS_FIX =
  "turn on Device encryption or BitLocker (Settings > Privacy & security > Device encryption)";
const MACOS_FIX = "turn on FileVault (System Settings > Privacy & Security > FileVault)";
const LINUX_FIX =
  "full-disk encryption (LUKS) is set up when the system is installed; see your distribution's guide";

/** The nearest folder that exists, so a data folder not created yet is still measured on its disk. */
function existingAncestor(dir: string, deps: DiskEncryptionDeps): string {
  const path = deps.os === "win32" ? win32 : posix;
  let cur = path.resolve(dir);
  for (;;) {
    if (deps.exists(cur)) return cur;
    const up = path.dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
}

function windowsScript(drive: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$id = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "$admin = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    "if ($admin) {",
    `  try { $v = Get-BitLockerVolume -MountPoint '${drive}'; "admin $($v.ProtectionStatus) $($v.VolumeStatus)" } catch { 'admin error' }`,
    "} else {",
    String.raw`  $p = (New-Object -ComObject Shell.Application).NameSpace('${drive}\').Self.ExtendedProperty('System.Volume.BitLockerProtection')`,
    '  "shell $p"',
    "}",
  ].join("\n");
}

function probeWindows(dir: string, deps: DiskEncryptionDeps): DiskEncryptionVerdict {
  const root = win32.parse(win32.resolve(dir)).root;
  const drive = root.replace(/\\$/, "");
  const check = `run \`manage-bde -status ${drive}\` in an administrator terminal`;
  if (!/^[A-Za-z]:$/.test(drive)) {
    return { kind: "unknown", volume: root, reason: "not a lettered drive", check };
  }
  const r = deps.run([
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    windowsScript(drive.toUpperCase()),
  ]);
  const out = r.stdout.trim().split(/\s+/);
  if (r.code !== 0) {
    return { kind: "unknown", volume: drive, reason: "the status query failed", check };
  }
  if (out[0] === "admin") {
    const [, protection, status] = out;
    if (protection === "On") return { kind: "encrypted", volume: drive, mechanism: "BitLocker" };
    if (protection === "Off" && status === "FullyDecrypted") {
      return { kind: "not_encrypted", volume: drive, fix: WINDOWS_FIX };
    }
    const reason =
      protection === undefined || protection === "error"
        ? "Get-BitLockerVolume failed"
        : `BitLocker protection is ${protection}, volume ${status ?? "unknown"}`;
    return { kind: "unknown", volume: drive, reason, check };
  }
  if (out[0] === "shell" && out[1] !== undefined && SHELL_PROTECTED_VALUES.has(out[1])) {
    return {
      kind: "encrypted",
      volume: drive,
      mechanism: "BitLocker, from File Explorer's drive status",
    };
  }
  return {
    kind: "unknown",
    volume: drive,
    reason: "Windows reports it only to an administrator",
    check,
  };
}

function probeMac(dir: string, deps: DiskEncryptionDeps): DiskEncryptionVerdict {
  const check = "run `fdesetup status`";
  const df = deps.run(["df", "-P", dir]);
  const last = df.stdout.trim().split("\n").at(-1) ?? "";
  // POSIX `df -P`: six columns, the mount point last; it may contain spaces.
  const mount = df.code === 0 ? last.split(/\s+/).slice(5).join(" ") : "";
  if (mount === "") {
    return { kind: "unknown", volume: dir, reason: "could not find its volume", check };
  }
  const info = deps.run(["diskutil", "info", mount]);
  const fv = /^[ \t]*FileVault:[ \t]*(Yes|No)[ \t]*$/m.exec(info.stdout)?.[1];
  if (info.code === 0 && fv === "Yes") {
    return { kind: "encrypted", volume: mount, mechanism: "FileVault" };
  }
  if (info.code === 0 && fv === "No") {
    return { kind: "not_encrypted", volume: mount, fix: MACOS_FIX };
  }
  return { kind: "unknown", volume: mount, reason: "diskutil did not say", check };
}

/** Filesystems that can encrypt by themselves, where no `crypt` layer does not mean "not encrypted". */
const SELF_ENCRYPTING_FS = new Set(["zfs", "ecryptfs", "bcachefs"]);

/** A btrfs source carries its subvolume as a `[/@home]` suffix: the device without it. */
function withoutSubvolume(source: string): string {
  const open = source.endsWith("]") ? source.indexOf("[") : -1;
  return open === -1 ? source : source.slice(0, open);
}

function probeLinux(dir: string, deps: DiskEncryptionDeps): DiskEncryptionVerdict {
  const check = "run `lsblk -o NAME,TYPE,MOUNTPOINTS`";
  const fm = deps.run(["findmnt", "-n", "-o", "SOURCE,FSTYPE", "--target", dir]);
  const parts = fm.stdout.trim().split(/\s+/);
  const fstype = parts.at(-1) ?? "";
  const source = withoutSubvolume(parts.slice(0, -1).join(" "));
  if (fm.code !== 0 || source === "") {
    return { kind: "unknown", volume: dir, reason: "could not find its device", check };
  }
  if (SELF_ENCRYPTING_FS.has(fstype)) {
    return { kind: "unknown", volume: source, reason: `${fstype} encrypts by itself`, check };
  }
  if (!source.startsWith("/dev/")) {
    return { kind: "unknown", volume: source, reason: `not a local disk (${fstype})`, check };
  }
  const ls = deps.run(["lsblk", "-s", "-n", "-o", "TYPE", source]);
  if (ls.code !== 0 || ls.stdout.trim() === "") {
    return { kind: "unknown", volume: source, reason: "lsblk could not read it", check };
  }
  if (ls.stdout.split(/\s+/).includes("crypt")) {
    return { kind: "encrypted", volume: source, mechanism: "LUKS / dm-crypt" };
  }
  return { kind: "not_encrypted", volume: source, fix: LINUX_FIX };
}

export function probeDiskEncryption(
  dataDir: string,
  deps: DiskEncryptionDeps,
): DiskEncryptionVerdict {
  const dir = existingAncestor(dataDir, deps);
  if (deps.os === "win32") return probeWindows(dir, deps);
  if (deps.os === "darwin") return probeMac(dir, deps);
  if (deps.os === "linux") return probeLinux(dir, deps);
  return {
    kind: "unknown",
    volume: dir,
    reason: `no check for ${deps.os}`,
    check: "check your system's disk encryption settings",
  };
}

/**
 * The printed line and its doctor severity. Only "not encrypted" is a 1: "could not tell" keeps its
 * `[warn]` line, but on Windows without admin rights it is the normal answer, and a 1 there would
 * fail every healthy install (owner ruling 2026-12-25).
 */
export function formatDiskEncryptionLine(v: DiskEncryptionVerdict): {
  readonly line: string;
  readonly exit: number;
} {
  if (v.kind === "encrypted") {
    return { line: `[ok] Disk encryption: ${v.volume} is encrypted (${v.mechanism}).`, exit: 0 };
  }
  if (v.kind === "not_encrypted") {
    return {
      line: `[warn] Disk encryption: ${v.volume} is NOT encrypted; anyone holding the disk can read Nimbus's data — ${v.fix}.`,
      exit: 1,
    };
  }
  return {
    line: `[warn] Disk encryption: could not tell for ${v.volume} (${v.reason}) — ${v.check}.`,
    exit: 0,
  };
}

function realRun(cmd: readonly string[]): DiskEncryptionRun {
  try {
    const p = Bun.spawnSync({
      cmd: [...cmd],
      stdout: "pipe",
      stderr: "ignore",
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return { code: p.exitCode, stdout: p.stdout.toString() };
  } catch {
    return { code: null, stdout: "" };
  }
}

export function createDiskEncryptionDeps(): DiskEncryptionDeps {
  return { os: platform(), run: realRun, exists: existsSync };
}

export function doctorPrintDiskEncryption(
  dataDir: string,
  deps: DiskEncryptionDeps = createDiskEncryptionDeps(),
): number {
  const { line, exit } = formatDiskEncryptionLine(probeDiskEncryption(dataDir, deps));
  console.log(line);
  return exit;
}
