import { type dlopen, type Pointer, ptr, toArrayBuffer } from "bun:ffi";
import { openWin32ConnectionSource } from "../win32-connections.ts";

// ---------------------------------------------------------------------------------------------
// Fake Win32
// ---------------------------------------------------------------------------------------------

type V4Row = {
  state: number;
  local: string;
  lport: number;
  remote: string;
  rport: number;
  pid: number;
};
type V6Row = {
  state: number;
  local: string;
  lport: number;
  remote: string;
  rport: number;
  pid: number;
};

export type FakeProcess = {
  /** FILETIME creation time. */
  creation: bigint;
  /** Container label of the process token's AppContainer SID, or null for a normal process. */
  container: string | null;
  /** false: OpenProcess fails (protected or already gone). */
  openable?: boolean;
  /** false: OpenProcessToken fails. */
  tokenReadable?: boolean;
};

export interface FakeState {
  v4: V4Row[];
  v6: V6Row[];
  procs: Map<number, FakeProcess>;
  /** The container label DeriveAppContainerSidFromAppContainerName answers for a name. */
  deriveLabel: (name: string) => string;
  deriveHr?: number;
  /** Extra bytes GetExtendedTcpTable claims to need, to force the growing-buffer path. */
  inflate?: number;
  tableRc?: number;
  missing?: readonly string[];
}

export interface Rec {
  names: string[];
  derived: number[];
  freed: number[];
  localFreed: number[];
  openProcess: number[];
  openToken: number[];
  handlesOpened: Set<number>;
  handlesClosed: number[];
  /** Process handle -> pid and token handle -> pid, shared by the fake kernel32 and advapi32. */
  procOf: Map<number, number>;
  tokenOf: Map<number, number>;
  libsClosed: string[];
  tableCalls: number[];
}
export const MIB_TCP_STATE_ESTAB = 5;

export function view(p: Pointer | number, len: number): Buffer {
  return Buffer.from(toArrayBuffer(p as Pointer, 0, len));
}

export function readWide(p: number): string {
  let s = "";
  for (let off = 0; off < 4096; off += 2) {
    const unit = Buffer.from(toArrayBuffer(p as Pointer, off, 2)).readUInt16LE(0);
    if (unit === 0) return s;
    s += String.fromCharCode(unit);
  }
  throw new Error("name buffer is not NUL-terminated");
}

function netPort(port: number): number {
  // Network byte order in the low 16 bits of a DWORD.
  return ((port & 0xff) << 8) | ((port >>> 8) & 0xff);
}

function v4Bytes(addr: string): number[] {
  return addr.split(".").map(Number);
}

function v6Bytes(addr: string): number[] {
  const [head, tail] = addr.includes("::") ? addr.split("::") : [addr, undefined];
  const h = head === "" || head === undefined ? [] : head.split(":");
  const t = tail === undefined || tail === "" ? [] : tail.split(":");
  const last = t.at(-1);
  if (last?.includes(".") === true) {
    // An embedded IPv4 tail (`::ffff:a.b.c.d`) is two groups.
    const [a = 0, b = 0, c = 0, d = 0] = last.split(".").map(Number);
    t.splice(-1, 1, ((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
  }
  const groups = [...h, ...new Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.flatMap((g) => {
    const n = Number.parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
}

export function tableBytes(af: number, s: FakeState): Buffer {
  if (af === 2) {
    const b = Buffer.alloc(4 + s.v4.length * 24);
    b.writeUInt32LE(s.v4.length, 0);
    s.v4.forEach((r, i) => {
      const o = 4 + i * 24;
      b.writeUInt32LE(r.state, o);
      Buffer.from(v4Bytes(r.local)).copy(b, o + 4);
      b.writeUInt32LE(netPort(r.lport), o + 8);
      Buffer.from(v4Bytes(r.remote)).copy(b, o + 12);
      b.writeUInt32LE(netPort(r.rport), o + 16);
      b.writeUInt32LE(r.pid, o + 20);
    });
    return b;
  }
  const b = Buffer.alloc(4 + s.v6.length * 56);
  b.writeUInt32LE(s.v6.length, 0);
  s.v6.forEach((r, i) => {
    const o = 4 + i * 56;
    Buffer.from(v6Bytes(r.local)).copy(b, o);
    b.writeUInt32LE(netPort(r.lport), o + 20);
    Buffer.from(v6Bytes(r.remote)).copy(b, o + 24);
    b.writeUInt32LE(netPort(r.rport), o + 44);
    b.writeUInt32LE(r.state, o + 48);
    b.writeUInt32LE(r.pid, o + 52);
  });
  return b;
}

export function newRec(): Rec {
  return {
    names: [],
    derived: [],
    freed: [],
    localFreed: [],
    openProcess: [],
    openToken: [],
    handlesOpened: new Set(),
    handlesClosed: [],
    procOf: new Map(),
    tokenOf: new Map(),
    libsClosed: [],
    tableCalls: [],
  };
}

export const PROFILE = "nimbus-ext-com.example.observed";
export const EXT = "S-1-15-2-ext";

export function state(over: Partial<FakeState> = {}): FakeState {
  return {
    v4: [],
    v6: [],
    procs: new Map(),
    deriveLabel: (n) => (n === PROFILE ? EXT : "S-1-15-2-wrong"),
    ...over,
  };
}

export const est = (pid: number, lport: number, remote: string, rport = 443): V4Row => ({
  state: MIB_TCP_STATE_ESTAB,
  local: "10.0.0.5",
  lport,
  remote,
  rport,
  pid,
});

/** One test file's own state. Call it once, at the top of the file. */
export function setupWin32ConnectionsTests() {
  /** Keeps every buffer the fake hands out alive for the test's life, so its address stays valid. */
  const keep: Buffer[] = [];

  /** SID address -> container label, for the fake EqualSid. */
  const sidLabel = new Map<number, string>();

  function fakeSid(label: string): number {
    const b = Buffer.alloc(16);
    b.write(label.slice(0, 15), "latin1");
    keep.push(b);
    const addr = ptr(b) as number;
    sidLabel.set(addr, label);
    return addr;
  }

  let nextHandle = 0x100;

  function fakeLibrary(name: string, s: FakeState, rec: Rec): Record<string, unknown> {
    const { procOf, tokenOf } = rec;
    const libs: Record<string, Record<string, unknown>> = {
      "iphlpapi.dll": {
        GetExtendedTcpTable: (
          buf: number,
          sizeP: number,
          _order: number,
          af: number,
          cls: number,
          _res: number,
        ): number => {
          rec.tableCalls.push(af);
          if (cls !== 5) throw new Error(`unexpected table class ${cls}`);
          if (s.tableRc !== undefined) return s.tableRc;
          const bytes = tableBytes(af, s);
          const size = new Uint32Array(toArrayBuffer(sizeP as Pointer, 0, 4));
          const need = bytes.length + (s.inflate ?? 0);
          if ((size[0] ?? 0) < need) {
            size[0] = need;
            return 122;
          }
          bytes.copy(view(buf, bytes.length));
          return 0;
        },
      },
      "userenv.dll": {
        DeriveAppContainerSidFromAppContainerName: (nameP: number, outP: number): number => {
          const n = readWide(nameP);
          rec.names.push(n);
          if (s.deriveHr !== undefined) return s.deriveHr;
          const addr = fakeSid(s.deriveLabel(n));
          rec.derived.push(addr);
          view(outP, 8).writeBigUInt64LE(BigInt(addr), 0);
          return 0;
        },
      },
      "advapi32.dll": {
        OpenProcessToken: (h: number, access: number, outP: number): number => {
          const pid = procOf.get(h);
          if (pid === undefined || access !== 0x0008) return 0;
          if (s.procs.get(pid)?.tokenReadable === false) return 0;
          rec.openToken.push(pid);
          const t = nextHandle++;
          tokenOf.set(t, pid);
          rec.handlesOpened.add(t);
          view(outP, 8).writeBigUInt64LE(BigInt(t), 0);
          return 1;
        },
        GetTokenInformation: (t: number, cls: number, buf: number, len: number, retP: number) => {
          const pid = tokenOf.get(t);
          if (pid === undefined || cls !== 31 || len < 8) return 0;
          const label = s.procs.get(pid)?.container ?? null;
          view(buf, 8).writeBigUInt64LE(label === null ? 0n : BigInt(fakeSid(label)), 0);
          view(retP, 4).writeUInt32LE(8, 0);
          return 1;
        },
        EqualSid: (a: number, b: number): number => {
          const la = sidLabel.get(a);
          const lb = sidLabel.get(b);
          if (la === undefined || lb === undefined) throw new Error("EqualSid on an unknown SID");
          return la === lb ? 1 : 0;
        },
        FreeSid: (p: number): null => {
          rec.freed.push(p);
          return null;
        },
      },
      "kernel32.dll": {
        OpenProcess: (access: number, _inherit: number, pid: number): number | null => {
          rec.openProcess.push(pid);
          const p = s.procs.get(pid);
          if (p === undefined || p.openable === false || access !== 0x1000) return null;
          const h = nextHandle++;
          procOf.set(h, pid);
          rec.handlesOpened.add(h);
          return h;
        },
        GetProcessTimes: (h: number, c: number, e: number, k: number, u: number): number => {
          const pid = procOf.get(h);
          if (pid === undefined) return 0;
          view(c, 8).writeBigUInt64LE(s.procs.get(pid)?.creation ?? 0n, 0);
          for (const p of [e, k, u]) view(p, 8).writeBigUInt64LE(0n, 0);
          return 1;
        },
        CloseHandle: (h: number): number => {
          rec.handlesClosed.push(h);
          return 1;
        },
        LocalFree: (p: number): null => {
          rec.localFreed.push(p);
          return null;
        },
      },
    };
    const lib = libs[name];
    if (lib === undefined) throw new Error(`unexpected library ${name}`);
    return lib;
  }

  function fakeOpen(s: FakeState, rec: Rec): typeof dlopen {
    const open = (name: string, decl: Record<string, unknown>) => {
      if (s.missing?.includes(name) === true) throw new Error(`${name}: cannot open shared object`);
      const all = fakeLibrary(name, s, rec);
      const symbols: Record<string, unknown> = {};
      for (const sym of Object.keys(decl)) {
        if (!(sym in all)) throw new Error(`${name} has no symbol ${sym}`);
        symbols[sym] = all[sym];
      }
      return { symbols, close: () => rec.libsClosed.push(name) };
    };
    return open as unknown as typeof dlopen;
  }

  function openOk(s: FakeState, rec: Rec) {
    const src = openWin32ConnectionSource({ profileName: PROFILE, dlopen: fakeOpen(s, rec) });
    if ("error" in src) throw new Error(`open failed: ${src.error}`);
    return src;
  }

  return { fakeOpen, openOk };
}
