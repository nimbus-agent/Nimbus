/**
 * Owner-only files on Windows (design `2026-12-02-ipc-secret-channel-design.md` §5.1, owner
 * decision 2026-12-02): the IPC proof key file is created with a protected DACL granting the
 * current user's SID alone, owner set to that SID, through `advapi32`/`kernel32` via `bun:ffi`.
 *
 * The file is BORN protected: `CreateFileW` with `CREATE_NEW` and a `SECURITY_ATTRIBUTES` built
 * from SDDL, so there is never a moment with inherited ACLs and nothing is changed by path
 * afterwards. Verification reads the descriptor back as SDDL and accepts only the owner-only
 * forms (`isOwnerOnlySddl` in `owner-only-sddl.ts`, pure, tested on every platform). This file is
 * only the native calls, exempt from the Linux coverage floor like `vault/win32.ts`.
 *
 * The DLLs load lazily on first call, so importing this module on macOS or Linux never `dlopen`s.
 */
import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";

import { addressAsPointer } from "../vault/ffi-ptr.ts";
import { isOwnerOnlySddl, ownerOnlySddl } from "./owner-only-sddl.ts";

const TOKEN_QUERY = 0x0008;
const TOKEN_USER_CLASS = 1;
const SDDL_REVISION_1 = 1;
const GENERIC_WRITE = 0x40000000;
const CREATE_NEW = 1;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const INVALID_HANDLE = 0xffffffffffffffffn;
const SE_FILE_OBJECT = 1;
const OWNER_SECURITY_INFORMATION = 0x1;
const DACL_SECURITY_INFORMATION = 0x4;
const SECURITY_ATTRIBUTES_BYTES = 24;

function loadLibs() {
  const advapi32 = dlopen("advapi32.dll", {
    OpenProcessToken: { args: [FFIType.u64, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    GetTokenInformation: {
      args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    ConvertSidToStringSidW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetNamedSecurityInfoW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
      ],
      returns: FFIType.u32,
    },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const kernel32 = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: FFIType.u64 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    CreateFileW: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.u64,
      ],
      returns: FFIType.u64,
    },
    WriteFile: {
      args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u64],
      returns: FFIType.i32,
    },
    LocalFree: { args: [FFIType.u64], returns: FFIType.u64 },
    lstrlenW: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  return { advapi32: advapi32.symbols, kernel32: kernel32.symbols };
}

let libs: ReturnType<typeof loadLibs> | undefined;
function win(): ReturnType<typeof loadLibs> {
  libs ??= loadLibs();
  return libs;
}

function wide(s: string): Buffer {
  return Buffer.from(`${s}\0`, "utf16le");
}

/** Reads a NUL-terminated UTF-16 string the OS allocated, then frees it with `LocalFree`. */
function takeWide(addr: bigint): string {
  const { kernel32 } = win();
  try {
    const chars = kernel32.lstrlenW(addr);
    const bytes = toArrayBuffer(addressAsPointer(addr), 0, chars * 2);
    return Buffer.from(bytes).toString("utf16le");
  } finally {
    kernel32.LocalFree(addr);
  }
}

function asBig(v: number | bigint): bigint {
  return typeof v === "bigint" ? v : BigInt(v);
}

export function currentUserSidString(): string {
  const { advapi32, kernel32 } = win();
  const tokenOut = new BigUint64Array(1);
  if (advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), TOKEN_QUERY, ptr(tokenOut)) === 0) {
    throw new Error("OpenProcessToken failed");
  }
  const token = tokenOut[0] ?? 0n;
  try {
    const needed = new Uint32Array(1);
    advapi32.GetTokenInformation(token, TOKEN_USER_CLASS, null, 0, ptr(needed));
    const size = needed[0] ?? 0;
    if (size === 0) throw new Error("GetTokenInformation size query failed");
    const info = new BigUint64Array(Math.ceil(size / 8));
    if (advapi32.GetTokenInformation(token, TOKEN_USER_CLASS, ptr(info), size, ptr(needed)) === 0) {
      throw new Error("GetTokenInformation failed");
    }
    // TOKEN_USER { SID_AND_ATTRIBUTES User } — the first field is the PSID.
    const sidOut = new BigUint64Array(1);
    if (advapi32.ConvertSidToStringSidW(info[0] ?? 0n, ptr(sidOut)) === 0) {
      throw new Error("ConvertSidToStringSidW failed");
    }
    return takeWide(sidOut[0] ?? 0n);
  } finally {
    kernel32.CloseHandle(token);
  }
}

/** Creates `path` (it must not exist) owner-only from birth and writes `contents` (UTF-8). */
export function writeOwnerOnlyFileWin32(path: string, contents: string): void {
  const { advapi32, kernel32 } = win();
  const sdOut = new BigUint64Array(1);
  const sddl = wide(ownerOnlySddl(currentUserSidString()));
  if (
    advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      ptr(sddl),
      SDDL_REVISION_1,
      ptr(sdOut),
      null,
    ) === 0
  ) {
    throw new Error("ConvertStringSecurityDescriptorToSecurityDescriptorW failed");
  }
  const sd = sdOut[0] ?? 0n;
  try {
    const sa = Buffer.alloc(SECURITY_ATTRIBUTES_BYTES);
    sa.writeUInt32LE(SECURITY_ATTRIBUTES_BYTES, 0);
    sa.writeBigUInt64LE(sd, 8);
    sa.writeUInt32LE(0, 16);
    const handle = asBig(
      kernel32.CreateFileW(
        ptr(wide(path)),
        GENERIC_WRITE,
        0,
        ptr(sa),
        CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL,
        0n,
      ),
    );
    if (handle === INVALID_HANDLE) throw new Error("CreateFileW failed");
    try {
      const data = Buffer.from(contents, "utf8");
      if (data.length === 0) return; // an empty buffer has no address to pass
      const written = new Uint32Array(1);
      if (kernel32.WriteFile(handle, ptr(data), data.length, ptr(written), 0n) === 0) {
        throw new Error("WriteFile failed");
      }
      if ((written[0] ?? 0) !== data.length) throw new Error("WriteFile wrote short");
    } finally {
      kernel32.CloseHandle(handle);
    }
  } finally {
    kernel32.LocalFree(sd);
  }
}

/** Reads `path`'s owner and DACL back; true only when they are owner-only for the current user. */
export function verifyOwnerOnlyFileWin32(path: string): boolean {
  const { advapi32, kernel32 } = win();
  const sdOut = new BigUint64Array(1);
  const info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
  const rc = advapi32.GetNamedSecurityInfoW(
    ptr(wide(path)),
    SE_FILE_OBJECT,
    info,
    null,
    null,
    null,
    null,
    ptr(sdOut),
  );
  if (rc !== 0) return false;
  const sd = sdOut[0] ?? 0n;
  try {
    const strOut = new BigUint64Array(1);
    if (
      advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW(
        sd,
        SDDL_REVISION_1,
        info,
        ptr(strOut),
        null,
      ) === 0
    ) {
      return false;
    }
    return isOwnerOnlySddl(takeWide(strOut[0] ?? 0n), currentUserSidString());
  } finally {
    kernel32.LocalFree(sd);
  }
}
