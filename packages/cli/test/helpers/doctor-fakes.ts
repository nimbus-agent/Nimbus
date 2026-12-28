import type { DiskEncryptionDeps } from "../../src/commands/doctor-disk-encryption.ts";
import type { FixKeyringDeps } from "../../src/commands/doctor-fix-keyring.ts";

/** A fixed "encrypted" disk answer, so a `runDoctor` test never starts PowerShell, diskutil or lsblk. */
export const ENCRYPTED_DISK_DEPS: DiskEncryptionDeps = {
  os: "linux",
  exists: () => true,
  run: (cmd) =>
    cmd[0] === "findmnt"
      ? { code: 0, stdout: "/dev/mapper/root ext4" }
      : { code: 0, stdout: "crypt" },
};

export function makeFixKeyringDeps(overrides: Partial<FixKeyringDeps> = {}): FixKeyringDeps {
  return {
    exec: {
      findSecretTool: () => "/usr/bin/secret-tool",
      lookupStderr: () => "",
      hasBinary: () => true,
      runQuery: () => ({ code: 0, stdout: "", stderr: "" }),
    },
    homeDir: () => "/home/tester",
    statMode: () => null,
    mkdirMode: () => {},
    writeFileMode: () => {},
    listDir: () => [],
    ...overrides,
  };
}
