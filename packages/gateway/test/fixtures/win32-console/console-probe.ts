/**
 * Writes, to the file named in argv[2], which processes share this process's console and whether
 * that console has a window. Run as a child by `console-less-parent.ts`.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

const k = dlopen("kernel32.dll", {
  GetConsoleProcessList: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
  GetConsoleWindow: { args: [], returns: FFIType.u64 },
});
const list = new Uint32Array(64);
const n = k.symbols.GetConsoleProcessList(ptr(list), list.length);
const out = {
  pid: process.pid,
  consolePids: Array.from(list.slice(0, Math.min(n, list.length))),
  window: BigInt(k.symbols.GetConsoleWindow()) !== 0n,
};
await Bun.write(process.argv[2] ?? "", JSON.stringify(out));
