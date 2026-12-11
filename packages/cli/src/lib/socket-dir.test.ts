/**
 * IPC secrets S5: the CLI's copy of the socket-folder rules. Cross-copy agreement is pinned by
 * `scripts/ci/socket-dir-parity.test.ts`; this file covers the CLI copy's own branches.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkPrivateSocketDir,
  effectiveUid,
  envNonEmpty,
  physicalPath,
  privateSocketDirFor,
  socketFolderToCheck,
  socketFolderUnsafe,
  traversedSocketFolder,
} from "./socket-dir.ts";

describe("pure rules", () => {
  test("an exported-but-empty variable reads as unset", () => {
    const get = (o: Record<string, string>) => (k: string) => o[k];
    expect(envNonEmpty(get({ A: "" }), "A")).toBeUndefined();
    expect(envNonEmpty(get({}), "A")).toBeUndefined();
    expect(envNonEmpty(get({ A: "x" }), "A")).toBe("x");
  });

  test("the effective uid is a number (0 where the platform has none)", () => {
    expect(Number.isInteger(effectiveUid())).toBe(true);
  });

  test("the effective uid falls back to the real uid, then to 0, where the platform lacks one", () => {
    const { geteuid, getuid } = process;
    try {
      Object.assign(process, { geteuid: undefined, getuid: () => 4242 });
      expect(effectiveUid()).toBe(4242);
      Object.assign(process, { getuid: undefined });
      expect(effectiveUid()).toBe(0);
    } finally {
      Object.assign(process, { geteuid, getuid });
    }
  });

  test("private-socket folders by name: Linux exact, macOS any case, never on Windows", () => {
    expect(privateSocketDirFor("/tmp/nimbus-7/s", "linux", 7)).toBe("/tmp/nimbus-7");
    expect(privateSocketDirFor("/tmp/NIMBUS-7/s", "linux", 7)).toBeUndefined();
    expect(privateSocketDirFor("/tmp/NIMBUS-7/s", "darwin", 7)).toBe("/tmp/NIMBUS-7");
    expect(privateSocketDirFor("/tmp/nimbus-7/s", "win32", 7)).toBeUndefined();
    expect(socketFolderToCheck("/tmp/nimbus-7/s", "win32", 7)).toBeUndefined();
    expect(socketFolderUnsafe("/tmp/nimbus-7/s", "win32")).toBe(false);
  });

  test("a path that is not in a private-socket folder is never checked", () => {
    expect(socketFolderToCheck("/run/user/7/nimbus-gateway.sock", "linux", 7)).toBeUndefined();
    expect(socketFolderUnsafe("/run/user/7/nimbus-gateway.sock", "linux")).toBe(false);
  });

  test("a parent that cannot be resolved falls back to the lexical folder", () => {
    expect(traversedSocketFolder("/no-such-root-s5/nimbus-7/s", "/lex")).toBe("/lex");
    expect(traversedSocketFolder("/no-such-root-s5/x/../s", "/lex")).toBe("/lex");
  });
});

describe.skipIf(process.platform === "win32")("on a real filesystem", () => {
  const root = mkdtempSync(join(tmpdir(), "nimbus-cli-s5-"));
  const real = realpathSync(root);
  const euid = effectiveUid();
  afterAll(() => {
    try {
      if (existsSync(join(root, "none"))) chmodSync(join(root, "none"), 0o700);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const mk = (name: string, mode: number): string => {
    const d = join(root, name);
    mkdirSync(d, { recursive: true });
    chmodSync(d, mode);
    return d;
  };

  test("each unsafe shape gives its reason, in the fixed order", () => {
    expect(checkPrivateSocketDir(mk("ok", 0o700), euid)).toBeUndefined();
    expect(checkPrivateSocketDir(mk("wide", 0o755), euid)).toBe("mode 755");
    expect(checkPrivateSocketDir(mk("none", 0o000), euid)).toBe("mode 000");
    symlinkSync(join(root, "ok"), join(root, "link"));
    expect(checkPrivateSocketDir(join(root, "link"), euid)).toBe("a symbolic link");
    writeFileSync(join(root, "file"), "");
    expect(checkPrivateSocketDir(join(root, "file"), euid)).toBe("not a directory");
    expect(checkPrivateSocketDir(join(root, "ok"), euid + 1)).toBe(`owned by uid ${euid}`);
    expect(checkPrivateSocketDir(join(root, "absent"), euid)).toBe("missing");
  });

  test("a relative socket path is resolved against the working directory", () => {
    const cwd = process.cwd();
    try {
      process.chdir(root);
      expect(traversedSocketFolder(`nimbus-${euid}/s.sock`, "/lex")).toBe(
        join(real, `nimbus-${euid}`),
      );
    } finally {
      process.chdir(cwd);
    }
  });

  test("physicalPath follows links where they occur and steps up from the real location", () => {
    mk("a/child", 0o700);
    symlinkSync(join(root, "a", "child"), join(root, "via"));
    symlinkSync("a/child", join(root, "rel"));
    expect(physicalPath(`${root}/via/..`)).toBe(join(real, "a"));
    expect(physicalPath(`${root}/rel/./..`)).toBe(join(real, "a"));
    symlinkSync(join(root, "loop"), join(root, "loop"));
    expect(() => physicalPath(`${root}/loop/x`)).toThrow();
  });

  test("a link AT the folder that points at a nimbus-<euid> folder is checked (and refused)", () => {
    const target = mk(`alias-target/nimbus-${euid}`, 0o700);
    symlinkSync(target, join(root, "alias"));
    expect(socketFolderUnsafe(join(root, "alias", "g.sock"), process.platform)).toBe(true);
  });

  test("after a dial, a missing private-socket folder is unsafe too", () => {
    const gone = join(root, "never", `nimbus-${euid}`, "s.sock");
    expect(socketFolderUnsafe(gone, process.platform)).toBe(false);
    expect(socketFolderUnsafe(gone, process.platform, "after")).toBe(true);
    const own = mk(`after-own/nimbus-${euid}`, 0o700);
    expect(socketFolderUnsafe(join(own, "s.sock"), process.platform, "after")).toBe(false);
  });

  test("the folder checked is the one the dial reaches, by either name", () => {
    const landed = mk(`deep/nimbus-${euid}`, 0o755);
    mk(`deep/nimbus-${euid}/x`, 0o700);
    symlinkSync(join(landed, "x"), join(root, "hop"));
    expect(socketFolderToCheck(`${root}/hop/../s.sock`, "linux", euid)).toBe(
      join(real, "deep", `nimbus-${euid}`),
    );
    expect(socketFolderUnsafe(`${root}/hop/../s.sock`, process.platform)).toBe(true);
    const own = mk(`mine/nimbus-${euid}`, 0o700);
    expect(socketFolderUnsafe(join(own, "s.sock"), process.platform)).toBe(false);
    expect(
      socketFolderUnsafe(join(root, "gone", `nimbus-${euid}`, "s.sock"), process.platform),
    ).toBe(false);
  });
});
