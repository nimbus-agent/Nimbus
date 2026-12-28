import { describe, expect, spyOn, test } from "bun:test";
import {
  createDiskEncryptionDeps,
  type DiskEncryptionDeps,
  type DiskEncryptionRun,
  doctorPrintDiskEncryption,
  formatDiskEncryptionLine,
  probeDiskEncryption,
} from "./doctor-disk-encryption.ts";

type Reply = DiskEncryptionRun | ((cmd: readonly string[]) => DiskEncryptionRun);

/** Fake deps: replies are matched by the command's first word; every call is recorded. */
function fake(
  os: NodeJS.Platform,
  replies: Record<string, Reply>,
  exists: (p: string) => boolean = () => true,
): DiskEncryptionDeps & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    os,
    exists,
    calls,
    run: (cmd) => {
      calls.push([...cmd]);
      const r = replies[cmd[0] ?? ""];
      if (r === undefined) return { code: 1, stdout: "" };
      return typeof r === "function" ? r(cmd) : r;
    },
  };
}

const ok = (stdout: string): DiskEncryptionRun => ({ code: 0, stdout });

describe("Windows", () => {
  const win = (stdout: string, code: number | null = 0) =>
    fake("win32", { "powershell.exe": { code, stdout } });

  test("elevated: ProtectionStatus On is encrypted", () => {
    expect(probeDiskEncryption("C:\\Users\\a\\nimbus", win("admin On FullyEncrypted"))).toEqual({
      kind: "encrypted",
      volume: "C:",
      mechanism: "BitLocker",
    });
  });

  test("elevated: Off and FullyDecrypted is not encrypted", () => {
    const v = probeDiskEncryption("D:\\data", win("admin Off FullyDecrypted"));
    expect(v.kind).toBe("not_encrypted");
    expect(v.volume).toBe("D:");
  });

  test("elevated: suspended protection is could-not-tell, naming both states", () => {
    const v = probeDiskEncryption("C:\\x", win("admin Off FullyEncrypted"));
    expect(v).toMatchObject({
      kind: "unknown",
      reason: "BitLocker protection is Off, volume FullyEncrypted",
    });
  });

  test("elevated: a failed Get-BitLockerVolume is could-not-tell", () => {
    const v = probeDiskEncryption("C:\\x", win("admin error"));
    expect(v).toMatchObject({ kind: "unknown", reason: "Get-BitLockerVolume failed" });
  });

  test("elevated: a reply with no status fields is could-not-tell", () => {
    expect(probeDiskEncryption("C:\\x", win("admin"))).toMatchObject({
      kind: "unknown",
      reason: "Get-BitLockerVolume failed",
    });
    expect(probeDiskEncryption("C:\\x", win("admin Off"))).toMatchObject({
      reason: "BitLocker protection is Off, volume unknown",
    });
  });

  test.each(["1", "3", "5"])("not elevated: Explorer value %s is encrypted", (n) => {
    const v = probeDiskEncryption("C:\\x", win(`shell ${n}`));
    expect(v).toMatchObject({ kind: "encrypted", volume: "C:" });
  });

  test.each(["0", "2", "6", ""])(
    "not elevated: Explorer value '%s' is never 'not encrypted'",
    (n) => {
      const v = probeDiskEncryption("C:\\x", win(`shell ${n}`));
      expect(v.kind).toBe("unknown");
      expect(v.kind === "unknown" && v.check).toContain("manage-bde -status C:");
    },
  );

  test("a failed PowerShell run is could-not-tell", () => {
    expect(probeDiskEncryption("C:\\x", win("", null)).kind).toBe("unknown");
    expect(probeDiskEncryption("C:\\x", win("admin On x", 1)).kind).toBe("unknown");
  });

  test("a UNC path is could-not-tell and runs nothing", () => {
    const d = win("admin On FullyEncrypted");
    const v = probeDiskEncryption("\\\\server\\share\\nimbus", d);
    expect(v).toMatchObject({ kind: "unknown", reason: "not a lettered drive" });
    expect(d.calls).toEqual([]);
  });

  test("the drive is passed to PowerShell upper-cased", () => {
    const d = win("shell 1");
    probeDiskEncryption("e:\\nimbus", d);
    const script = d.calls[0]?.at(-1) ?? "";
    expect(script).toContain("-MountPoint 'E:'");
    expect(script).toContain("NameSpace('E:\\')");
  });
});

describe("macOS", () => {
  const df = ok(
    "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s5 1 1 1 1% /System/Volumes/Data\n",
  );

  test("FileVault: Yes is encrypted on the data folder's mount", () => {
    const d = fake("darwin", { df, diskutil: ok("   FileVault:                 Yes\n") });
    expect(probeDiskEncryption("/Users/a/Library/nimbus", d)).toEqual({
      kind: "encrypted",
      volume: "/System/Volumes/Data",
      mechanism: "FileVault",
    });
    expect(d.calls[1]).toEqual(["diskutil", "info", "/System/Volumes/Data"]);
  });

  test("FileVault: No is not encrypted", () => {
    const d = fake("darwin", { df, diskutil: ok("FileVault: No\n") });
    expect(probeDiskEncryption("/x", d).kind).toBe("not_encrypted");
  });

  test("the FileVault line is read among the others, and its value only from the same line", () => {
    const others = (line: string) =>
      ok(`   Volume Name:               Data\n${line}\n   Read-Only Volume:          No\n`);
    const yes = fake("darwin", { df, diskutil: others("   FileVault:                 Yes  ") });
    expect(probeDiskEncryption("/x", yes).kind).toBe("encrypted");
    const empty = fake("darwin", { df, diskutil: others("   FileVault:\n   Yes") });
    expect(probeDiskEncryption("/x", empty).kind).toBe("unknown");
  });

  test("a mount point with spaces is kept whole", () => {
    const spaced = ok(
      "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk4s1 1 1 1 1% /Volumes/My Disk\n",
    );
    const d = fake("darwin", { df: spaced, diskutil: ok("FileVault: Yes") });
    expect(probeDiskEncryption("/Volumes/My Disk/n", d).volume).toBe("/Volumes/My Disk");
  });

  test("no FileVault line, or a failed df, is could-not-tell", () => {
    expect(probeDiskEncryption("/x", fake("darwin", { df, diskutil: ok("Name: x") })).kind).toBe(
      "unknown",
    );
    expect(probeDiskEncryption("/x", fake("darwin", {})).kind).toBe("unknown");
  });
});

describe("Linux", () => {
  test("a crypt ancestor is encrypted", () => {
    const d = fake("linux", {
      findmnt: ok("/dev/mapper/root ext4\n"),
      lsblk: ok("crypt\npart\ndisk\n"),
    });
    expect(probeDiskEncryption("/home/a/.local/share/nimbus", d)).toEqual({
      kind: "encrypted",
      volume: "/dev/mapper/root",
      mechanism: "LUKS / dm-crypt",
    });
  });

  test.each([
    ["[/@home]", "a subvolume"],
    ["[/@snap[1]]", "a subvolume with brackets in its name"],
    ["[/@home][/x]", "a subvolume with a bracketed part"],
    ["", "no subvolume"],
  ])("a btrfs source ending %p reaches lsblk as its device (%s)", (suffix) => {
    const d = fake("linux", {
      findmnt: ok(`/dev/nvme0n1p2${suffix} btrfs\n`),
      lsblk: ok("part\ndisk\n"),
    });
    expect(probeDiskEncryption("/home/a", d).kind).toBe("not_encrypted");
    expect(d.calls[1]).toEqual(["lsblk", "-s", "-n", "-o", "TYPE", "/dev/nvme0n1p2"]);
  });

  test.each(["zfs", "ecryptfs", "bcachefs"])("%s is could-not-tell", (fs) => {
    const d = fake("linux", { findmnt: ok(`pool/home ${fs}\n`) });
    expect(probeDiskEncryption("/home/a", d).kind).toBe("unknown");
  });

  test("a non-device source (overlay, tmpfs, nfs) is could-not-tell", () => {
    const d = fake("linux", { findmnt: ok("overlay overlay\n") });
    expect(probeDiskEncryption("/x", d)).toMatchObject({
      kind: "unknown",
      reason: "not a local disk (overlay)",
    });
  });

  test("failed findmnt or lsblk is could-not-tell", () => {
    expect(probeDiskEncryption("/x", fake("linux", {})).kind).toBe("unknown");
    const d = fake("linux", { findmnt: ok("/dev/sda1 ext4\n"), lsblk: { code: 1, stdout: "" } });
    expect(probeDiskEncryption("/x", d).kind).toBe("unknown");
  });
});

test("an OS with no check is could-not-tell", () => {
  expect(probeDiskEncryption("/x", fake("freebsd", {}))).toMatchObject({
    kind: "unknown",
    reason: "no check for freebsd",
  });
});

test("a data folder not created yet is measured at its nearest existing parent", () => {
  const d = fake(
    "linux",
    { findmnt: ok("/dev/sda1 ext4\n"), lsblk: ok("part\n") },
    (p) => p === "/home",
  );
  probeDiskEncryption("/home/a/new/nimbus", d);
  expect(d.calls[0]?.at(-1)).toBe("/home");
});

test("the walk up stops at the root when nothing exists", () => {
  const d = fake("linux", {}, () => false);
  probeDiskEncryption("/a/b", d);
  expect(d.calls[0]?.at(-1)).toBe("/");
});

describe("formatDiskEncryptionLine", () => {
  test("encrypted is [ok], severity 0", () => {
    expect(
      formatDiskEncryptionLine({ kind: "encrypted", volume: "C:", mechanism: "BitLocker" }),
    ).toEqual({
      line: "[ok] Disk encryption: C: is encrypted (BitLocker).",
      exit: 0,
    });
  });

  test("not encrypted is [warn] with the fix, severity 1", () => {
    const r = formatDiskEncryptionLine({ kind: "not_encrypted", volume: "/", fix: "do X" });
    expect(r.exit).toBe(1);
    expect(r.line).toStartWith("[warn] Disk encryption: / is NOT encrypted");
    expect(r.line).toEndWith("do X.");
  });

  test("could-not-tell is [warn], severity 0, and never reads as encrypted", () => {
    const r = formatDiskEncryptionLine({ kind: "unknown", volume: "C:", reason: "r", check: "c" });
    expect(r).toEqual({ line: "[warn] Disk encryption: could not tell for C: (r) — c.", exit: 0 });
  });
});

test("doctorPrintDiskEncryption prints one line and returns its severity", () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const d = fake("linux", { findmnt: ok("/dev/mapper/r ext4"), lsblk: ok("crypt") });
    expect(doctorPrintDiskEncryption("/x", d)).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toStartWith("[ok] Disk encryption:");
  } finally {
    log.mockRestore();
  }
});

test("the real probe on this machine answers without throwing", () => {
  const deps = createDiskEncryptionDeps();
  const { line } = formatDiskEncryptionLine(probeDiskEncryption(process.cwd(), deps));
  expect(line).toMatch(/^\[(ok|warn)\] Disk encryption: /);
}, 20_000);
