import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OwnerOnlyFiles } from "../../platform/owner-only-file.ts";
import { parseHex32, proofKeyFileName, toHex } from "./ipc-proof-crypto.ts";
import { publishProofKey, retireProofKey, stageProofKey } from "./ipc-proof-key-file.ts";

const SOCKET = "/run/user/1000/nimbus-gateway.sock";
const posixOnly = test.skipIf(process.platform === "win32");

let root: string;
let dataDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-proof-key-"));
  dataDir = join(root, "data");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function ready(logs: string[] = []): { key: Uint8Array; path: string } {
  const s = publishProofKey({
    dataDir,
    socketPath: SOCKET,
    platform: process.platform,
    log: (m) => logs.push(m),
  });
  if (s.status !== "ready") throw new Error(`expected ready, got ${s.reason}`);
  return s;
}

describe("publishProofKey (POSIX)", () => {
  posixOnly("publishes a 64-hex key file named for the socket, mode 0600", () => {
    const s = ready();
    expect(s.path).toBe(join(dataDir, proofKeyFileName(SOCKET, process.platform)));
    const text = readFileSync(s.path, "utf8");
    expect(text).toMatch(/^[0-9a-f]{64}$/);
    expect(parseHex32(text)).toEqual(s.key);
    expect(lstatSync(s.path).mode & 0o777).toBe(0o600);
  });

  posixOnly("a new key on every publish, at the same path", () => {
    const a = ready();
    const b = ready();
    expect(b.path).toBe(a.path);
    expect(toHex(b.key)).not.toBe(toHex(a.key));
    expect(readFileSync(b.path, "utf8")).toBe(toHex(b.key));
  });

  posixOnly("a group-writable data dir is tightened to 0700, then ready", () => {
    ready();
    chmodSync(dataDir, 0o775);
    const logs: string[] = [];
    ready(logs);
    expect(lstatSync(dataDir).mode & 0o777).toBe(0o700);
    expect(logs.some((l) => l.includes("tightened"))).toBe(true);
  });

  posixOnly("a data dir that is a symlink to a directory you own is ready", () => {
    const real = join(root, "elsewhere");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, dataDir);
    const s = ready();
    expect(readFileSync(s.path, "utf8")).toBe(toHex(s.key));
    expect(lstatSync(dataDir).isSymbolicLink()).toBe(true);
  });

  posixOnly("a symlink at the key path is replaced, never followed", () => {
    ready();
    const target = join(root, "victim.txt");
    writeFileSync(target, "untouched");
    const path = join(dataDir, proofKeyFileName(SOCKET, process.platform));
    rmSync(path);
    symlinkSync(target, path);
    const s = ready();
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(lstatSync(s.path).isSymbolicLink()).toBe(false);
  });

  posixOnly("a data dir owned by someone else is unavailable and leaves no key file", () => {
    ready();
    const s = publishProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: process.platform,
      uid: (process.getuid?.() ?? 0) + 4242,
    });
    expect(s.status).toBe("unavailable");
    expect(existsSync(join(dataDir, proofKeyFileName(SOCKET, process.platform)))).toBe(false);
    expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  posixOnly("no key bytes in any log line", () => {
    ready();
    chmodSync(dataDir, 0o775);
    const logs: string[] = [];
    const s = ready(logs);
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) expect(l).not.toContain(toHex(s.key));
  });
});

describe.skipIf(process.platform !== "win32")("publishProofKey (Windows)", () => {
  test("the key file in a temp data dir is ready and owner-only", async () => {
    const { verifyOwnerOnlyFileWin32 } = await import("../../platform/win32-owner-only-file.ts");
    const s = ready();
    expect(readFileSync(s.path, "utf8")).toBe(toHex(s.key));
    expect(verifyOwnerOnlyFileWin32(s.path)).toBe(true);
    expect(toHex(ready().key)).not.toBe(toHex(s.key));
  });

  test("a CLI process reading the old key while the gateway republishes: the retry wins (Review Focus 3)", async () => {
    const a = ready();
    // A separate process opens the old key file, says so, and holds it until the first rename
    // has failed against it (the release file), so the hold cannot end before the rename runs.
    // Its own 10 s deadline ends it if no release ever comes. The paths travel as arguments, never
    // inside the script's source.
    const release = join(root, "release-holder");
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        'const fs=require("node:fs");const [,key,release]=process.argv;const fd=fs.openSync(key,"r");process.stdout.write("held\\n");const end=Date.now()+10000;const t=setInterval(()=>{if(fs.existsSync(release)||Date.now()>end){clearInterval(t);fs.closeSync(fd);process.exit(0)}},5);',
        a.path,
        release,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    try {
      const reader = (holder.stdout as ReadableStream<Uint8Array>).getReader();
      await reader.read(); // "held"
      let renames = 0;
      let failures = 0;
      const second = publishProofKey({
        dataDir,
        socketPath: SOCKET,
        platform: "win32",
        rename: (from, to) => {
          renames++;
          try {
            renameSync(from, to);
          } catch (e) {
            failures++;
            // Synchronous on purpose: the retry loop blocks the event loop between attempts.
            writeFileSync(release, "");
            throw e;
          }
        },
      });
      await holder.exited;
      expect(second.status).toBe("ready");
      // The hold really blocked the first rename, and a later attempt replaced the file.
      expect(failures).toBeGreaterThanOrEqual(1);
      expect(renames).toBeGreaterThanOrEqual(2);
      expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      holder.kill();
    }
  });
});

/** A stand-in for the Windows owner-only file calls, so the win32 branch runs on every OS. */
function fakeOwnerOnly(verifyResult = true): OwnerOnlyFiles {
  return {
    prepareDir: (dir: string) => {
      mkdirSync(dir, { recursive: true });
    },
    create: (path: string, contents: string) => writeFileSync(path, contents, { flag: "wx" }),
    verify: (_path: string) => verifyResult,
  };
}

describe("publishProofKey — staged, committed and retried (every OS, owner-only files faked)", () => {
  test("stages, renames into place and verifies", () => {
    const s = publishProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: "win32",
      files: fakeOwnerOnly(),
    });
    if (s.status !== "ready") throw new Error(s.reason);
    expect(readFileSync(s.path, "utf8")).toBe(toHex(s.key));
    expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("a file that does not verify as owner-only is unavailable and leaves nothing", () => {
    const s = publishProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: "win32",
      files: fakeOwnerOnly(false),
    });
    expect(s.status).toBe("unavailable");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  test("a rename that fails twice with EBUSY then succeeds is ready (Review Focus 3)", () => {
    let calls = 0;
    const s = publishProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: "win32",
      files: fakeOwnerOnly(),
      rename: (from, to) => {
        calls++;
        if (calls <= 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        renameSync(from, to);
      },
    });
    expect(s.status).toBe("ready");
    expect(calls).toBe(3);
  });

  test("a rename that always fails is unavailable and leaves no temp or key file", () => {
    let calls = 0;
    const s = publishProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: "win32",
      files: fakeOwnerOnly(),
      rename: () => {
        calls++;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    });
    expect(s.status).toBe("unavailable");
    expect(calls).toBe(5);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  test("a non-retryable rename error fails at once", () => {
    let calls = 0;
    const s = publishProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: "win32",
      files: fakeOwnerOnly(),
      rename: () => {
        calls++;
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
    });
    expect(s.status).toBe("unavailable");
    expect(calls).toBe(1);
  });

  test("a staged key that is aborted leaves the final name untouched", () => {
    const first = publishProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: "win32",
      files: fakeOwnerOnly(),
    });
    if (first.status !== "ready") throw new Error(first.reason);
    const staged = stageProofKey({
      dataDir,
      socketPath: SOCKET,
      platform: "win32",
      files: fakeOwnerOnly(),
    });
    if (staged.status !== "staged") throw new Error(staged.reason);
    staged.abort();
    expect(readFileSync(first.path, "utf8")).toBe(toHex(first.key));
    expect(readdirSync(dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("retireProofKey", () => {
  test("removes the file and tolerates a missing one", () => {
    const path = join(root, "ipc-proof-x.key");
    writeFileSync(path, "ab".repeat(32));
    retireProofKey(path);
    expect(existsSync(path)).toBe(false);
    expect(() => retireProofKey(path)).not.toThrow();
  });
});
