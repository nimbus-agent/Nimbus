/**
 * IPC secrets S5: the private socket folder. The parity table below is carried verbatim by the CLI
 * copy, the desktop bridge's Rust tests and `@nimbus-dev/client` (`scripts/ci/socket-dir-parity.test.ts`).
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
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
  defaultPosixSocketDir,
  ensurePrivateSocketDir,
  envNonEmpty,
  fallbackDirPath,
  physicalPath,
  privateSocketDirFor,
  SocketDirUnsafeError,
  socketFolderToCheck,
  traversedSocketFolder,
} from "./socket-dir.ts";

const env =
  (o: Record<string, string>) =>
  (k: string): string | undefined =>
    o[k];

describe("socket folder derivation (S5 parity table)", () => {
  test("default socket folders", () => {
    expect(defaultPosixSocketDir("linux", env({}), 1000, "/tmp")).toBe("/tmp/nimbus-1000");
    expect(defaultPosixSocketDir("linux", env({ XDG_RUNTIME_DIR: "" }), 1000, "/var/tmp")).toBe(
      "/var/tmp/nimbus-1000",
    );
    expect(
      defaultPosixSocketDir("linux", env({ XDG_RUNTIME_DIR: "/run/user/1000" }), 1000, "/tmp"),
    ).toBe("/run/user/1000");
    expect(defaultPosixSocketDir("darwin", env({}), 501, "/var/x")).toBe("/tmp/nimbus-501");
    expect(defaultPosixSocketDir("darwin", env({ TMPDIR: "" }), 501, "/var/x")).toBe(
      "/tmp/nimbus-501",
    );
    expect(
      defaultPosixSocketDir("darwin", env({ TMPDIR: "/var/folders/ab/T/" }), 501, "/var/x"),
    ).toBe("/var/folders/ab/T/");
  });

  test("the fallback folder does not depend on XDG_RUNTIME_DIR or TMPDIR", () => {
    expect(fallbackDirPath("linux", 1000, "/tmp")).toBe("/tmp/nimbus-1000");
    expect(fallbackDirPath("darwin", 501, "/var/x")).toBe("/tmp/nimbus-501");
  });

  test("which socket paths are checked: any folder named exactly nimbus-<euid>", () => {
    const linux = (p: string) => privateSocketDirFor(p, "linux", 1000);
    expect(linux("/tmp/nimbus-1000/nimbus-gateway.sock")).toBe("/tmp/nimbus-1000");
    expect(linux("/var/tmp/nimbus-1000/nimbus-gateway.sock")).toBe("/var/tmp/nimbus-1000");
    expect(linux("/home/u/nimbus-1000/x.sock")).toBe("/home/u/nimbus-1000");
    expect(linux("/run/user/1000/nimbus-gateway.sock")).toBeUndefined();
    expect(linux("/tmp/nimbus-1000/./x.sock")).toBe("/tmp/nimbus-1000");
    expect(linux("/tmp/nimbus-1000/../nimbus-1000/x.sock")).toBe("/tmp/nimbus-1000");
    expect(linux("/tmp/nimbus-1000/nimbus-gateway-demo-abc123.sock")).toBe("/tmp/nimbus-1000");
    expect(linux("/tmp/nimbus-1001/x.sock")).toBeUndefined();
    expect(linux("/tmp/nimbus-10000/x.sock")).toBeUndefined();
    expect(linux("/tmp/NIMBUS-1000/x.sock")).toBeUndefined();
    const mac = (p: string) => privateSocketDirFor(p, "darwin", 501);
    expect(mac("/tmp/nimbus-501/nimbus-gateway.sock")).toBe("/tmp/nimbus-501");
    expect(mac("/private/tmp/nimbus-501/x.sock")).toBe("/private/tmp/nimbus-501");
    expect(mac("/var/folders/ab/T/nimbus-gateway.sock")).toBeUndefined();
    expect(mac("/tmp/NIMBUS-501/x.sock")).toBe("/tmp/NIMBUS-501");
    expect(privateSocketDirFor("C:/pipe-ish/nimbus-0/x", "win32", 0)).toBeUndefined();
  });

  test("a relative TMPDIR still yields a folder the check recognises", () => {
    const dir = defaultPosixSocketDir("linux", env({ TMPDIR: "tmp" }), 1000, "tmp");
    expect(privateSocketDirFor(`${dir}/nimbus-gateway.sock`, "linux", 1000)).toBeDefined();
  });

  test("an exported-but-empty variable reads as unset", () => {
    expect(envNonEmpty(env({ A: "" }), "A")).toBeUndefined();
    expect(envNonEmpty(env({}), "A")).toBeUndefined();
    expect(envNonEmpty(env({ A: "x" }), "A")).toBe("x");
  });
});

describe.skipIf(process.platform === "win32")("a relative socket path", () => {
  test("is resolved against the working directory, as listen resolves it", () => {
    const cwd = process.cwd();
    const work = mkdtempSync(join(tmpdir(), "nimbus-s5-cwd-"));
    try {
      process.chdir(work);
      // Read back: macOS reports /tmp as /private/tmp once you are in it.
      const here = process.cwd();
      expect(privateSocketDirFor("nimbus-1000/nimbus-gateway.sock", "linux", 1000)).toBe(
        join(here, "nimbus-1000"),
      );
    } finally {
      process.chdir(cwd);
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("the private folder on a real filesystem", () => {
  const root = mkdtempSync(join(tmpdir(), "nimbus-gw-s5-"));
  afterAll(() => {
    try {
      // A 000 folder cannot be listed, so rm would fail; it exists only if its test ran.
      if (existsSync(join(root, "none"))) chmodSync(join(root, "none"), 0o700);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const euid = process.geteuid?.() ?? 0;
  const mk = (name: string, mode: number): string => {
    const d = join(root, name);
    mkdirSync(d);
    chmodSync(d, mode);
    return d;
  };
  const sock = (dir: string): string => join(dir, "nimbus-gateway.sock");

  test("each unsafe shape gives its reason, in the fixed order", () => {
    expect(checkPrivateSocketDir(mk("ok", 0o700), euid)).toBeUndefined();
    expect(checkPrivateSocketDir(mk("wide", 0o755), euid)).toBe("mode 755");
    expect(checkPrivateSocketDir(mk("none", 0o000), euid)).toBe("mode 000");
    symlinkSync(join(root, "ok"), join(root, "link"));
    expect(checkPrivateSocketDir(join(root, "link"), euid)).toBe("a symbolic link");
    symlinkSync(join(root, "gone"), join(root, "dangling"));
    expect(checkPrivateSocketDir(join(root, "dangling"), euid)).toBe("a symbolic link");
    writeFileSync(join(root, "file"), "");
    expect(checkPrivateSocketDir(join(root, "file"), euid)).toBe("not a directory");
    expect(checkPrivateSocketDir(join(root, "ok"), euid + 1)).toBe(`owned by uid ${euid}`);
    expect(checkPrivateSocketDir(join(root, "absent"), euid)).toBe("missing");
  });

  test("a link followed by .. is judged where the kernel lands (traversedSocketFolder)", () => {
    // <root>/entry -> <root>/attacker/child, so <root>/entry/.. is <root>/attacker, not <root>.
    mkdirSync(join(root, "attacker", "child"), { recursive: true });
    symlinkSync(join(root, "attacker", "child"), join(root, "entry"));
    const lexical = join(root, `nimbus-${euid}`);
    // macOS reports the temp folder under /private: compare with where the kernel really is.
    const real = realpathSync(root);
    expect(
      traversedSocketFolder(`${root}/entry/../nimbus-${euid}/nimbus-gateway.sock`, lexical),
    ).toBe(join(real, "attacker", `nimbus-${euid}`));
    // No link: the physical folder is the lexical one, as the kernel spells it.
    expect(traversedSocketFolder(`${root}/nimbus-${euid}/s.sock`, lexical)).toBe(
      join(real, `nimbus-${euid}`),
    );
  });

  test("a link AT the folder that points at a nimbus-<euid> folder is checked (and refused)", () => {
    const target = join(root, "alias-target", `nimbus-${euid}`);
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(root, "alias"));
    const dir = socketFolderToCheck(join(root, "alias", "g.sock"), process.platform, euid);
    expect(dir).toBe(join(realpathSync(root), "alias"));
    expect(checkPrivateSocketDir(dir ?? "", euid)).toBe("a symbolic link");
  });

  test("a link chain past the kernel's 40-link budget is refused quickly, not walked exponentially", () => {
    // 24 links, each naming the next twice: under a depth-only limit of 40 that is 2^24 walks.
    const chain = join(root, "chain");
    mkdirSync(chain);
    for (let i = 1; i < 24; i++) symlinkSync(`a${i + 1}/a${i + 1}`, join(chain, `a${i}`));
    symlinkSync(".", join(chain, "a24"));
    const t0 = Date.now();
    expect(() => physicalPath(`${chain}/a1`)).toThrow("ELOOP");
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("ensurePrivateSocketDir creates a missing folder 0700", () => {
    const d = join(root, "fresh");
    ensurePrivateSocketDir(d, sock(d), euid);
    const st = lstatSync(d);
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o777).toBe(0o700);
  });

  test("ensurePrivateSocketDir accepts our 0700 folder holding a stale socket (crash restart)", () => {
    const d = mk("restart", 0o700);
    writeFileSync(sock(d), "");
    expect(() => ensurePrivateSocketDir(d, sock(d), euid)).not.toThrow();
  });

  test("ensurePrivateSocketDir refuses an unsafe folder and never repairs it", () => {
    const d = mk("hostile", 0o755);
    let err: unknown;
    try {
      ensurePrivateSocketDir(d, sock(d), euid);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SocketDirUnsafeError);
    const msg = String(err);
    expect(msg).toContain(`Refusing to listen on ${sock(d)}: ${d} is not a private folder`);
    expect(msg).toContain("(mode 755)");
    expect(msg).toContain("XDG_RUNTIME_DIR");
    expect(lstatSync(d).mode & 0o777).toBe(0o755);
    symlinkSync(join(root, "restart"), join(root, "planted"));
    expect(() =>
      ensurePrivateSocketDir(join(root, "planted"), sock(join(root, "planted")), euid),
    ).toThrow(/a symbolic link/);
  });
});
