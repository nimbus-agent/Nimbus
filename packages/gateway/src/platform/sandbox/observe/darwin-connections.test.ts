/**
 * The macOS connection source.
 *
 * This file drives `openDarwinConnectionSource` on ANY host through its `dlopen` seam: the fake
 * below stands in for libproc and answers through the very pointers the source passes, the way the
 * kernel does (a PID list, `proc_bsdinfo`, a `proc_fdinfo` array and a `socket_fdinfo` written into
 * the caller's buffer, and the byte count returned). Every struct is built from the offsets the
 * spike printed from the macOS SDK on the runner (run 41614991421), written out HERE a second time
 * rather than imported, so a typo in the source's constants block cannot agree with itself.
 *
 * The real thing on macOS is `darwin-connections.real.test.ts`.
 */

import { FFIType } from "bun:ffi";
import { describe, expect, test } from "bun:test";
import { openDarwinConnectionSource } from "./darwin-connections.ts";
import {
  fakeOpen,
  newRec,
  openOk,
  PROX_FDTYPE_SOCKET,
  PROX_FDTYPE_VNODE,
  ROOT,
  SOCKINFO_TCP,
  state,
  tcp,
} from "./testing/darwin-connections.test-helpers.ts";

const SOCKINFO_IN = 1;
const SOCKINFO_UN = 3;

// ---------------------------------------------------------------------------------------------
// Unit tests (any host)
// ---------------------------------------------------------------------------------------------

describe("openDarwinConnectionSource (fake libproc)", () => {
  test("decodes IPv4 and IPv6 remotes and both ports", () => {
    const rec = newRec();
    const s = state([
      [
        ROOT,
        {
          ppid: 1,
          fds: [
            tcp(3, 50001, "140.82.112.5", 443),
            tcp(4, 50002, "2606:50c0:8000:0:0:0:0:154", 8443),
            tcp(5, 65535, "2001:db8:0:0:1:0:0:1", 1),
            tcp(6, 1, "0:0:0:0:0:ffff:8c52:7006", 443),
            tcp(7, 258, "255.0.1.2", 513),
          ],
        },
      ],
    ]);
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "140.82.112.5", remotePort: 443 },
      { pid: ROOT, localPort: 50002, remoteIp: "2606:50c0:8000::154", remotePort: 8443 },
      // RFC 5952: the FIRST of two equal zero runs is the one compressed.
      { pid: ROOT, localPort: 65535, remoteIp: "2001:db8::1:0:0:1", remotePort: 1 },
      // A v6 socket's IPv4-mapped remote, as Node prints one.
      { pid: ROOT, localPort: 1, remoteIp: "::ffff:140.82.112.6", remotePort: 443 },
      // 258 = 0x0102 and 513 = 0x0201: a byte-order mistake swaps these.
      { pid: ROOT, localPort: 258, remoteIp: "255.0.1.2", remotePort: 513 },
    ]);
    src.close();
  });

  test("skips non-socket fds without asking for socket info, and non-TCP sockets", () => {
    const rec = newRec();
    const s = state([
      [
        ROOT,
        {
          ppid: 1,
          fds: [
            { fd: 0, type: PROX_FDTYPE_VNODE },
            { fd: 1, type: PROX_FDTYPE_VNODE },
            {
              fd: 3,
              type: PROX_FDTYPE_SOCKET,
              socket: { kind: SOCKINFO_IN, lport: 5353, rport: 53, remote: "8.8.8.8" },
            },
            {
              fd: 4,
              type: PROX_FDTYPE_SOCKET,
              socket: { kind: SOCKINFO_UN, lport: 0, rport: 7, remote: "1.2.3.4" },
            },
            tcp(5, 50001, "140.82.112.5"),
          ],
        },
      ],
    ]);
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "140.82.112.5", remotePort: 443 },
    ]);
    expect(rec.nonSocketQueried).toEqual([]);
    expect(rec.socketCalls).toEqual([`${ROOT}/3`, `${ROOT}/4`, `${ROOT}/5`]);
    src.close();
  });

  test("skips listeners (no remote port), zero remote addresses and unknown address families", () => {
    const rec = newRec();
    const s = state([
      [
        ROOT,
        {
          ppid: 1,
          fds: [
            tcp(3, 8080, "0.0.0.0", 0),
            tcp(4, 8081, "9.9.9.9", 0),
            tcp(5, 8082, "0.0.0.0", 443),
            tcp(6, 8083, "0:0:0:0:0:0:0:0", 443),
            {
              fd: 7,
              type: PROX_FDTYPE_SOCKET,
              socket: { kind: SOCKINFO_TCP, lport: 8084, rport: 443, remote: "1.1.1.1", vflag: 0 },
            },
            tcp(8, 50001, "140.82.112.5"),
          ],
        },
      ],
    ]);
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "140.82.112.5", remotePort: 443 },
    ]);
    src.close();
  });

  test("declares the libproc signatures it calls", () => {
    const rec = newRec();
    const src = openOk(state([]), rec);
    expect(rec.decls).toEqual([
      {
        proc_listpids: {
          args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
        proc_pidinfo: {
          args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
        proc_pidfdinfo: {
          args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      },
    ]);
    src.close();
  });

  test("opens libSystem, falls back to libproc, and is an error when neither loads", () => {
    const first = newRec();
    openOk(state([]), first).close();
    expect(first.opened).toEqual(["/usr/lib/libSystem.B.dylib"]);

    const fallback = newRec();
    const s = state([]);
    s.missing = ["/usr/lib/libSystem.B.dylib"];
    openOk(s, fallback).close();
    expect(fallback.opened).toEqual(["/usr/lib/libproc.dylib"]);

    const none = newRec();
    const n = state([]);
    n.missing = ["/usr/lib/libproc.dylib", "/usr/lib/libSystem.B.dylib"];
    const src = openDarwinConnectionSource({ rootPid: ROOT, dlopen: fakeOpen(n, none) });
    expect(src).toEqual({ error: expect.stringContaining("libSystem.B.dylib") });
    expect(src).toEqual({ error: expect.stringContaining("libproc.dylib") });
  });

  test("refuses a root PID that is not a positive integer", () => {
    for (const rootPid of [0, -1, 1.5, Number.NaN]) {
      const rec = newRec();
      const src = openDarwinConnectionSource({ rootPid, dlopen: fakeOpen(state([]), rec) });
      expect(src).toEqual({ error: expect.stringContaining("root PID") });
      expect(rec.opened).toEqual([]);
    }
  });

  test("close closes the library once, and poll after close throws", () => {
    const rec = newRec();
    const src = openOk(state([]), rec);
    src.close();
    src.close();
    expect(rec.closed).toEqual(["/usr/lib/libSystem.B.dylib"]);
    expect(() => src.poll()).toThrow(/closed/);
  });
});
