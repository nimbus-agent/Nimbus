/**
 * On a real gateway pipe: its access list is one entry for its owner, and an account that counts
 * only as `Everyone` cannot open it.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createIpcServer } from "../ipc/server/server.ts";
import type { IPCServer } from "../ipc/types.ts";
import { createMockVault } from "../vault/mock.ts";
import { isOwnerOnlySddl, ownerInSddl } from "./owner-only-sddl.ts";
import { currentUserSidString } from "./win32-owner-only-file.ts";
import { restrictPipeToOwnerWin32 } from "./win32-owner-only-pipe.ts";
import { sddlFromDescriptor, wide } from "./win32-security-descriptor.ts";

const GENERIC_READ = 0x80000000;
const FILE_SHARE_READ_WRITE = 3;
const OPEN_EXISTING = 3;
const PIPE_ACCESS_DUPLEX = 0x3;
const PIPE_UNLIMITED_INSTANCES = 255;
const SE_KERNEL_OBJECT = 6;
const OWNER_AND_DACL = 0x1 | 0x4;
const TOKEN_DUPLICATE_IMPERSONATE_QUERY = 0x000e;
const ADMINISTRATORS = "S-1-5-32-544";
const INVALID_HANDLE = 0xffffffffffffffffn;

function loadTestLibs() {
  const kernel32 = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.u64,
        FFIType.u32,
        FFIType.u32,
        FFIType.u64,
      ],
      returns: FFIType.u64,
    },
    CreateNamedPipeW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u64,
      ],
      returns: FFIType.u64,
    },
    GetCurrentProcess: { args: [], returns: FFIType.u64 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    LocalFree: { args: [FFIType.u64], returns: FFIType.u64 },
  }).symbols;
  const advapi32 = dlopen("advapi32.dll", {
    GetSecurityInfo: {
      args: [
        FFIType.u64,
        FFIType.u32,
        FFIType.u32,
        FFIType.u64,
        FFIType.u64,
        FFIType.u64,
        FFIType.u64,
        FFIType.ptr,
      ],
      returns: FFIType.u32,
    },
    OpenProcessToken: { args: [FFIType.u64, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    ConvertStringSidToSidW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CreateRestrictedToken: {
      args: [
        FFIType.u64,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u64,
        FFIType.u32,
        FFIType.u64,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    ImpersonateLoggedOnUser: { args: [FFIType.u64], returns: FFIType.i32 },
    RevertToSelf: { args: [], returns: FFIType.i32 },
  }).symbols;
  return { kernel32, advapi32 };
}

describe.skipIf(process.platform !== "win32")("the gateway's pipe (Windows)", () => {
  const pipe = `\\\\.\\pipe\\nimbus-owner-${randomUUID()}`;
  const plainPipe = `\\\\.\\pipe\\nimbus-owner-plain-${randomUUID()}`;
  let libs: ReturnType<typeof loadTestLibs>;
  let outsider = 0n;
  let dir: string;
  let server: IPCServer;
  let plain: net.Server;

  /**
   * A token in which the user's own SID and Administrators may only refuse, so that it is let in
   * only where `Everyone` is.
   */
  function outsiderToken(): bigint {
    const { kernel32, advapi32 } = libs;
    const token = new BigUint64Array(1);
    if (
      advapi32.OpenProcessToken(
        kernel32.GetCurrentProcess(),
        TOKEN_DUPLICATE_IMPERSONATE_QUERY,
        ptr(token),
      ) === 0
    ) {
      throw new Error("OpenProcessToken failed");
    }
    const sids = [currentUserSidString(), ADMINISTRATORS];
    // Two SID_AND_ATTRIBUTES: a PSID and its attributes, 16 bytes each.
    const disabled = new BigUint64Array(sids.length * 2);
    for (const [i, sid] of sids.entries()) {
      const out = new BigUint64Array(1);
      if (advapi32.ConvertStringSidToSidW(ptr(wide(sid)), ptr(out)) === 0) {
        throw new Error("ConvertStringSidToSidW failed");
      }
      disabled[i * 2] = out[0] ?? 0n;
    }
    const restricted = new BigUint64Array(1);
    const made = advapi32.CreateRestrictedToken(
      token[0] ?? 0n,
      0,
      sids.length,
      ptr(disabled),
      0,
      0n,
      0,
      0n,
      ptr(restricted),
    );
    kernel32.LocalFree(disabled[0] ?? 0n);
    kernel32.LocalFree(disabled[2] ?? 0n);
    kernel32.CloseHandle(token[0] ?? 0n);
    if (made === 0) throw new Error("CreateRestrictedToken failed");
    return restricted[0] ?? 0n;
  }

  /** Opens `name` for reading as the current thread; true when it is let in. */
  function mayOpen(name: string): boolean {
    const handle = BigInt(
      libs.kernel32.CreateFileW(
        ptr(wide(name)),
        GENERIC_READ,
        FILE_SHARE_READ_WRITE,
        0n,
        OPEN_EXISTING,
        0,
        0n,
      ),
    );
    if (handle === INVALID_HANDLE) return false;
    libs.kernel32.CloseHandle(handle);
    return true;
  }

  function outsiderMayOpen(name: string): boolean {
    if (libs.advapi32.ImpersonateLoggedOnUser(outsider) === 0) {
      throw new Error("ImpersonateLoggedOnUser failed");
    }
    try {
      return mayOpen(name);
    } finally {
      libs.advapi32.RevertToSelf();
    }
  }

  /** Owner and access list of the pipe, read through one more instance of it. */
  function sddlOfPipe(name: string): string {
    const { kernel32, advapi32 } = libs;
    const handle = BigInt(
      kernel32.CreateNamedPipeW(
        ptr(wide(name)),
        PIPE_ACCESS_DUPLEX,
        0,
        PIPE_UNLIMITED_INSTANCES,
        0,
        0,
        0,
        0n,
      ),
    );
    if (handle === INVALID_HANDLE) throw new Error("CreateNamedPipeW failed");
    try {
      const sd = new BigUint64Array(1);
      const rc = advapi32.GetSecurityInfo(
        handle,
        SE_KERNEL_OBJECT,
        OWNER_AND_DACL,
        0n,
        0n,
        0n,
        0n,
        ptr(sd),
      );
      if (rc !== 0) throw new Error("GetSecurityInfo failed");
      try {
        return sddlFromDescriptor(sd[0] ?? 0n, OWNER_AND_DACL) ?? "";
      } finally {
        kernel32.LocalFree(sd[0] ?? 0n);
      }
    } finally {
      kernel32.CloseHandle(handle);
    }
  }

  beforeAll(async () => {
    libs = loadTestLibs();
    outsider = outsiderToken();
    dir = mkdtempSync(join(tmpdir(), "nimbus-pipe-owner-"));
    server = createIpcServer({
      listenPath: pipe,
      dataDir: dir,
      vault: createMockVault(),
      version: "0.0.0-test",
    });
    await server.start();
    plain = net.createServer((sock) => sock.on("error", () => {}));
    await new Promise<void>((resolve) => plain.listen(plainPipe, () => resolve()));
  });

  afterAll(async () => {
    await server.stop();
    await new Promise<void>((resolve) => plain.close(() => resolve()));
    libs.kernel32.CloseHandle(outsider);
    rmSync(dir, { recursive: true, force: true });
  });

  test("its access list is one entry, for its owner", () => {
    const sddl = sddlOfPipe(pipe);
    const owner = ownerInSddl(sddl) ?? "";
    expect(owner).not.toBe("");
    expect(isOwnerOnlySddl(sddl, owner)).toBe(true);
  });

  test("an account that counts only as Everyone cannot open it", () => {
    // The token does open a pipe without the rule, so the refusal below comes from the rule.
    expect(outsiderMayOpen(plainPipe)).toBe(true);
    expect(mayOpen(pipe)).toBe(true);
    expect(outsiderMayOpen(pipe)).toBe(false);
    expect(mayOpen(pipe)).toBe(true);
  });

  test("a call that fails is named", () => {
    expect(() => restrictPipeToOwnerWin32("\\\\.\\pipe\\")).toThrow("CreateNamedPipeW failed");
  });
});
