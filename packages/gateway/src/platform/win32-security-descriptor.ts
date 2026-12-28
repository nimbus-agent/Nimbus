/**
 * The native calls shared by the Windows owner-only rules (the key file and the named pipe):
 * UTF-16 strings, and the conversion between SDDL text and a security descriptor. Like its users it
 * is exempt from the Linux coverage floor.
 *
 * The DLLs load lazily on first call, so importing this module on macOS or Linux never `dlopen`s.
 */
import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";

import { addressAsPointer } from "../vault/ffi-ptr.ts";

const SDDL_REVISION_1 = 1;

function loadLibs() {
  const advapi32 = dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const kernel32 = dlopen("kernel32.dll", {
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

export function wide(s: string): Buffer {
  return Buffer.from(`${s}\0`, "utf16le");
}

/** Frees memory Windows allocated for the caller. */
export function localFree(addr: bigint): void {
  win().kernel32.LocalFree(addr);
}

/** Reads a NUL-terminated UTF-16 string the OS allocated, then frees it with `LocalFree`. */
export function takeWide(addr: bigint): string {
  try {
    const chars = win().kernel32.lstrlenW(addr);
    const bytes = toArrayBuffer(addressAsPointer(addr), 0, chars * 2);
    return Buffer.from(bytes).toString("utf16le");
  } finally {
    localFree(addr);
  }
}

/** The descriptor `sddl` describes. The caller frees it with `localFree`. */
export function descriptorFromSddl(sddl: string): bigint {
  const out = new BigUint64Array(1);
  const text = wide(sddl);
  if (
    win().advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      ptr(text),
      SDDL_REVISION_1,
      ptr(out),
      null,
    ) === 0
  ) {
    throw new Error("ConvertStringSecurityDescriptorToSecurityDescriptorW failed");
  }
  return out[0] ?? 0n;
}

/** `sd` as SDDL text, limited to the parts `info` names; `undefined` when Windows refuses. */
export function sddlFromDescriptor(sd: bigint, info: number): string | undefined {
  const out = new BigUint64Array(1);
  if (
    win().advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW(
      sd,
      SDDL_REVISION_1,
      info,
      ptr(out),
      null,
    ) === 0
  ) {
    return undefined;
  }
  return takeWide(out[0] ?? 0n);
}
