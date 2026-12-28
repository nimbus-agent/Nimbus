import { type dlopen, type Pointer, toArrayBuffer } from "bun:ffi";
import { openDarwinConnectionSource } from "../darwin-connections.ts";

// ---------------------------------------------------------------------------------------------
// The SDK layout, independently of the source (spike artifact of run 41614991421)
// ---------------------------------------------------------------------------------------------

const PROC_ALL_PIDS = 1;
const PROC_PIDLISTFDS = 1;
const PROC_PIDTBSDINFO = 3;
const PROC_PIDFDSOCKETINFO = 3;
export const FDINFO_BYTES = 8;
export const PROX_FDTYPE_VNODE = 1;
export const PROX_FDTYPE_SOCKET = 2;
const BSDINFO_BYTES = 136;
const PBI_PPID = 16;
const SOCKET_FDINFO_BYTES = 792;
const SOI_KIND = 256;
export const SOCKINFO_TCP = 2;
const INSI_FPORT = 264;
const INSI_LPORT = 268;
const INSI_VFLAG = 288;
const INSI_FADDR = 296;
const INSI_FADDR_V4 = 308;
const INI_IPV4 = 1;
const INI_IPV6 = 2;

// ---------------------------------------------------------------------------------------------
// Fake libproc
// ---------------------------------------------------------------------------------------------

type FakeSocket = {
  kind: number;
  lport: number;
  rport: number;
  /** A dotted quad (INI_IPV4) or a full 16-byte IPv6 address as 8 hex groups (INI_IPV6). */
  remote: string;
  /** Defaults from `remote`: IPv4 when it has dots. */
  vflag?: number;
};

export type FakeFd = { fd: number; type: number; socket?: FakeSocket };

export type FakeProc = {
  ppid: number;
  fds?: FakeFd[];
  /** false: PROC_PIDTBSDINFO fails (another user's process, or already gone). */
  bsdReadable?: boolean;
  /** false: PROC_PIDLISTFDS fails (EPERM, or already gone). */
  fdsReadable?: boolean;
  /** true: PROC_PIDFDSOCKETINFO writes fewer bytes than the struct. */
  socketShort?: boolean;
};

interface FakeState {
  procs: Map<number, FakeProc>;
  /** The listing order (defaults to the map's order). */
  listing?: number[];
  /** What proc_listpids returns instead of a byte count. */
  listRc?: number;
  /**
   * PIDs the fake leaves in the caller's buffer PAST the ones it reports, the way a reused buffer
   * holds the previous pass's PIDs. Reading past the returned byte count finds them.
   */
  stale?: number[];
  missing?: readonly string[];
}

interface Rec {
  opened: string[];
  closed: string[];
  decls: Record<string, unknown>[];
  listSizes: number[];
  bsdCalls: number[];
  fdListCalls: number[];
  fdListSizes: number[];
  socketCalls: string[];
  nonSocketQueried: string[];
}

export function newRec(): Rec {
  return {
    opened: [],
    closed: [],
    decls: [],
    listSizes: [],
    bsdCalls: [],
    fdListCalls: [],
    fdListSizes: [],
    socketCalls: [],
    nonSocketQueried: [],
  };
}

function view(p: Pointer | number, len: number): Buffer {
  return Buffer.from(toArrayBuffer(p as Pointer, 0, len));
}

function netPort(port: number): number {
  // Network byte order in the low 16 bits of an int.
  return ((port & 0xff) << 8) | ((port >>> 8) & 0xff);
}

function v4Bytes(addr: string): number[] {
  return addr.split(".").map(Number);
}

function v6Bytes(addr: string): number[] {
  const groups = addr.split(":");
  if (groups.length !== 8) throw new Error(`fake wants 8 IPv6 groups: ${addr}`);
  return groups.flatMap((g) => {
    const n = Number.parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
}

function writeSocket(buf: Buffer, s: FakeSocket): void {
  // Junk everywhere the source must not read, so a wrong offset reads garbage, not a lucky zero.
  buf.fill(0xcd);
  buf.writeInt32LE(s.kind, SOI_KIND);
  buf.writeUInt32LE(netPort(s.rport), INSI_FPORT);
  buf.writeUInt32LE(netPort(s.lport), INSI_LPORT);
  const v4 = s.remote.includes(".");
  buf[INSI_VFLAG] = s.vflag ?? (v4 ? INI_IPV4 : INI_IPV6);
  if (v4) {
    // struct in4in6_addr: three pad words, then the IPv4 address.
    buf.fill(0, INSI_FADDR, INSI_FADDR_V4);
    Buffer.from(v4Bytes(s.remote)).copy(buf, INSI_FADDR_V4);
  } else {
    Buffer.from(v6Bytes(s.remote)).copy(buf, INSI_FADDR);
  }
}

function listPids(s: FakeState, rec: Rec, type: number, info: number, buf: number, size: number) {
  if (type !== PROC_ALL_PIDS || info !== 0) throw new Error(`proc_listpids(${type}, ${info})`);
  rec.listSizes.push(size);
  if (s.listRc !== undefined) return s.listRc;
  const pids = s.listing ?? [...s.procs.keys()];
  const cap = Math.floor(size / 4);
  const n = Math.min(pids.length, cap);
  const out = new Int32Array(toArrayBuffer(buf as Pointer, 0, cap * 4));
  for (let i = 0; i < n; i++) out[i] = pids[i] ?? 0;
  const stale = s.stale ?? [];
  for (let i = 0; i < stale.length && n + i < cap; i++) out[n + i] = stale[i] ?? 0;
  // Bytes, not a count: what proc_listpids returns.
  return n * 4;
}

function bsdInfo(p: FakeProc | undefined, buf: number, size: number): number {
  if (size !== BSDINFO_BYTES) throw new Error(`PROC_PIDTBSDINFO with ${size} bytes`);
  if (p === undefined || p.bsdReadable === false) return 0;
  const b = view(buf, size);
  b.fill(0xab);
  b.writeUInt32LE(p.ppid, PBI_PPID);
  return BSDINFO_BYTES;
}

function listFds(p: FakeProc | undefined, buf: number, size: number): number {
  if (p === undefined || p.fdsReadable === false) return 0;
  const fds = p.fds ?? [];
  const n = Math.min(fds.length, Math.floor(size / FDINFO_BYTES));
  const b = view(buf, size);
  for (let i = 0; i < n; i++) {
    const f = fds[i];
    if (f === undefined) continue;
    b.writeInt32LE(f.fd, i * FDINFO_BYTES);
    b.writeUInt32LE(f.type, i * FDINFO_BYTES + 4);
  }
  return n * FDINFO_BYTES;
}

function pidInfo(s: FakeState, rec: Rec, pid: number, flavor: number, buf: number, size: number) {
  const p = s.procs.get(pid);
  if (flavor === PROC_PIDTBSDINFO) {
    rec.bsdCalls.push(pid);
    return bsdInfo(p, buf, size);
  }
  if (flavor === PROC_PIDLISTFDS) {
    rec.fdListCalls.push(pid);
    rec.fdListSizes.push(size);
    return listFds(p, buf, size);
  }
  throw new Error(`unexpected proc_pidinfo flavor ${flavor}`);
}

function pidFdInfo(
  s: FakeState,
  rec: Rec,
  pid: number,
  fd: number,
  flavor: number,
  buf: number,
  size: number,
) {
  if (flavor !== PROC_PIDFDSOCKETINFO || size !== SOCKET_FDINFO_BYTES) {
    throw new Error(`proc_pidfdinfo flavor ${flavor} with ${size} bytes`);
  }
  rec.socketCalls.push(`${pid}/${fd}`);
  const p = s.procs.get(pid);
  const f = p?.fds?.find((x) => x.fd === fd);
  if (p === undefined || f === undefined) return 0;
  if (f.type !== PROX_FDTYPE_SOCKET || f.socket === undefined) {
    rec.nonSocketQueried.push(`${pid}/${fd}`);
    return 0;
  }
  const b = view(buf, size);
  writeSocket(b, f.socket);
  return p.socketShort === true ? 400 : SOCKET_FDINFO_BYTES;
}

export function fakeOpen(s: FakeState, rec: Rec): typeof dlopen {
  const open = (path: string, decl: Record<string, unknown>) => {
    if (s.missing?.includes(path) === true) throw new Error(`${path}: image not found`);
    rec.opened.push(path);
    rec.decls.push(decl);
    const all: Record<string, unknown> = {
      proc_listpids: (t: number, i: number, b: number, z: number) => listPids(s, rec, t, i, b, z),
      proc_pidinfo: (pid: number, f: number, arg: number | bigint, b: number, z: number) => {
        if (BigInt(arg) !== 0n) throw new Error(`proc_pidinfo arg ${arg}`);
        return pidInfo(s, rec, pid, f, b, z);
      },
      proc_pidfdinfo: (pid: number, fd: number, f: number, b: number, z: number) =>
        pidFdInfo(s, rec, pid, fd, f, b, z),
    };
    const symbols: Record<string, unknown> = {};
    for (const sym of Object.keys(decl)) {
      if (!(sym in all)) throw new Error(`${path} has no symbol ${sym}`);
      symbols[sym] = all[sym];
    }
    return { symbols, close: () => rec.closed.push(path) };
  };
  return open as unknown as typeof dlopen;
}

export const ROOT = 500;

export const tcp = (fd: number, lport: number, remote: string, rport = 443): FakeFd => ({
  fd,
  type: PROX_FDTYPE_SOCKET,
  socket: { kind: SOCKINFO_TCP, lport, rport, remote },
});

export function openOk(s: FakeState, rec: Rec, rootPid = ROOT) {
  const src = openDarwinConnectionSource({ rootPid, dlopen: fakeOpen(s, rec) });
  if ("error" in src) throw new Error(`open failed: ${src.error}`);
  return src;
}

export const byPort = (a: { localPort: number }, b: { localPort: number }) =>
  a.localPort - b.localPort;

export function state(entries: [number, FakeProc][]): FakeState {
  return { procs: new Map(entries) };
}
