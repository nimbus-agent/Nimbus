/**
 * The owner-only rule of the gateway's named pipe. Neither Bun nor the gateway gives the pipe an
 * access list at creation, and Windows' default one lets `Everyone` read, so the list is set right
 * after the listen. Only native calls here, exempt from the Linux coverage floor like
 * `win32-owner-only-file.ts`.
 *
 * The DLLs load lazily on first call, so importing this module on macOS or Linux never `dlopen`s.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

import { isOwnerOnlySddl, ownerInSddl, ownerOnlySddl } from "./owner-only-sddl.ts";
import {
  descriptorFromSddl,
  localFree,
  sddlFromDescriptor,
  wide,
} from "./win32-security-descriptor.ts";

const PIPE_ACCESS_DUPLEX = 0x3;
const WRITE_DAC = 0x00040000;
const PIPE_UNLIMITED_INSTANCES = 255;
const SE_KERNEL_OBJECT = 6;
const OWNER_SECURITY_INFORMATION = 0x1;
const DACL_SECURITY_INFORMATION = 0x4;
const INVALID_HANDLE = 0xffffffffffffffffn;

function loadLibs() {
  const advapi32 = dlopen("advapi32.dll", {
    GetSecurityInfo: {
      args: [
        FFIType.u64,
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
    SetKernelObjectSecurity: {
      args: [FFIType.u64, FFIType.u32, FFIType.u64],
      returns: FFIType.i32,
    },
  });
  const kernel32 = dlopen("kernel32.dll", {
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
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  return { advapi32: advapi32.symbols, kernel32: kernel32.symbols };
}

let libs: ReturnType<typeof loadLibs> | undefined;
function win(): ReturnType<typeof loadLibs> {
  libs ??= loadLibs();
  return libs;
}

/** The pipe's owner and access list, as SDDL. */
function readSddl(handle: bigint): string {
  const info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
  const out = new BigUint64Array(1);
  const rc = win().advapi32.GetSecurityInfo(
    handle,
    SE_KERNEL_OBJECT,
    info,
    null,
    null,
    null,
    null,
    ptr(out),
  );
  if (rc !== 0) throw new Error(`GetSecurityInfo failed (${rc})`);
  const sd = out[0] ?? 0n;
  try {
    const sddl = sddlFromDescriptor(sd, info);
    if (sddl === undefined) {
      throw new Error("ConvertSecurityDescriptorToStringSecurityDescriptorW failed");
    }
    return sddl;
  } finally {
    localFree(sd);
  }
}

/**
 * Leaves the listening pipe `pipe` with one access entry, for the account that owns it, and returns
 * once that has been read back. The owner and not the current user: in an elevated gateway the owner
 * is Administrators, and naming the user would let in more programs than before.
 */
export function restrictPipeToOwnerWin32(pipe: string): void {
  const { advapi32, kernel32 } = win();
  const name = wide(pipe);
  // One more server instance of the pipe: a full pipe cannot block it, and it starts no session. While it is open a
  // client can land on it, when all of the server's own waiting instances are taken (four, as measured). That client is
  // cut off when the handle closes, and has to connect again.
  const handle = BigInt(
    kernel32.CreateNamedPipeW(
      ptr(name),
      PIPE_ACCESS_DUPLEX | WRITE_DAC,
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
    const owner = ownerInSddl(readSddl(handle));
    if (owner === undefined) throw new Error("GetSecurityInfo returned no owner");
    const sd = descriptorFromSddl(ownerOnlySddl(owner));
    try {
      if (advapi32.SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, sd) === 0) {
        throw new Error("SetKernelObjectSecurity failed");
      }
    } finally {
      localFree(sd);
    }
    if (!isOwnerOnlySddl(readSddl(handle), owner)) {
      throw new Error("SetKernelObjectSecurity left a list that is not owner-only");
    }
  } finally {
    kernel32.CloseHandle(handle);
  }
}
