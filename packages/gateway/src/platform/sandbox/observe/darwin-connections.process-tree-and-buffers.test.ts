import { describe, expect, test } from "bun:test";
import {
  byPort,
  type FakeFd,
  type FakeProc,
  FDINFO_BYTES,
  newRec,
  openOk,
  PROX_FDTYPE_VNODE,
  ROOT,
  state,
  tcp,
} from "./testing/darwin-connections.test-helpers.ts";

// ---------------------------------------------------------------------------------------------
// Unit tests (any host)
// ---------------------------------------------------------------------------------------------

describe("openDarwinConnectionSource (fake libproc)", () => {
  test("proc_listpids returns BYTES: 12 bytes is 3 PIDs, and nothing past them is read", () => {
    const rec = newRec();
    const s = state([
      [ROOT, { ppid: 1, fds: [tcp(3, 50001, "140.82.112.5")] }],
      [501, { ppid: ROOT, fds: [tcp(4, 50002, "140.82.112.6")] }],
      [1, { ppid: 0 }],
      // A descendant with a connection that is NOT in this pass's listing: only stale buffer
      // contents name it. Reading 12 entries instead of 3 would find it.
      [777, { ppid: ROOT, fds: [tcp(5, 50099, "6.6.6.6")] }],
    ]);
    s.listing = [ROOT, 501, 1];
    s.stale = [777, 777, 777, 777, 777, 777, 777, 777, 777];
    const src = openOk(s, rec);
    expect(src.poll().sort(byPort)).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "140.82.112.5", remotePort: 443 },
      { pid: 501, localPort: 50002, remoteIp: "140.82.112.6", remotePort: 443 },
    ]);
    expect(rec.bsdCalls).not.toContain(777);
    expect(rec.fdListCalls).not.toContain(777);
    src.close();
  });

  test("finds descendants through two levels and nothing outside the tree", () => {
    const rec = newRec();
    const s = state([
      [1, { ppid: 0 }],
      // Listed before its parent: the tree must not depend on listing order.
      [620, { ppid: 610, fds: [tcp(3, 50003, "1.1.1.3")] }],
      [ROOT, { ppid: 400, fds: [tcp(3, 50001, "1.1.1.1")] }],
      [610, { ppid: ROOT, fds: [tcp(7, 50002, "1.1.1.2")] }],
      // The root's parent and a sibling of the root: not descendants.
      [400, { ppid: 1, fds: [tcp(3, 50010, "9.9.9.1")] }],
      [700, { ppid: 400, fds: [tcp(3, 50011, "9.9.9.2")] }],
      // A child of an unrelated process.
      [710, { ppid: 700, fds: [tcp(3, 50012, "9.9.9.3")] }],
    ]);
    const src = openOk(s, rec);
    expect(src.poll().sort(byPort)).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "1.1.1.1", remotePort: 443 },
      { pid: 610, localPort: 50002, remoteIp: "1.1.1.2", remotePort: 443 },
      { pid: 620, localPort: 50003, remoteIp: "1.1.1.3", remotePort: 443 },
    ]);
    // Only the tree's fds are listed.
    expect([...rec.fdListCalls].sort((a, b) => a - b)).toEqual([ROOT, 610, 620]);
    src.close();
  });

  test("a parent-PID cycle outside or inside the tree does not loop", () => {
    const rec = newRec();
    const s = state([
      [ROOT, { ppid: 600, fds: [tcp(3, 50001, "1.1.1.1")] }],
      // 600 claims ROOT as its parent while ROOT claims 600: a stale snapshot can say this.
      [600, { ppid: ROOT, fds: [tcp(3, 50002, "1.1.1.2")] }],
      [800, { ppid: 801 }],
      [801, { ppid: 800 }],
      [0, { ppid: 0 }],
    ]);
    const src = openOk(s, rec);
    expect(src.poll().sort(byPort)).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "1.1.1.1", remotePort: 443 },
      { pid: 600, localPort: 50002, remoteIp: "1.1.1.2", remotePort: 443 },
    ]);
    // PID 0 is never asked about.
    expect(rec.bsdCalls).not.toContain(0);
    expect(rec.fdListCalls.filter((p) => p === ROOT)).toHaveLength(1);
    src.close();
  });

  test("a process that cannot be read is not attributed, and the poll goes on", () => {
    const rec = newRec();
    const s = state([
      [ROOT, { ppid: 1, fds: [tcp(3, 50001, "1.1.1.1")] }],
      // Its parent cannot be read, so it is not known to be in the tree.
      [610, { ppid: ROOT, bsdReadable: false, fds: [tcp(3, 50002, "1.1.1.2")] }],
      // In the tree, but its fd list cannot be read.
      [620, { ppid: ROOT, fdsReadable: false, fds: [tcp(3, 50003, "1.1.1.3")] }],
      // In the tree, but socket info comes back short.
      [630, { ppid: ROOT, socketShort: true, fds: [tcp(3, 50004, "1.1.1.4")] }],
      [640, { ppid: ROOT, fds: [tcp(3, 50005, "1.1.1.5")] }],
    ]);
    const src = openOk(s, rec);
    expect(src.poll().sort(byPort)).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "1.1.1.1", remotePort: 443 },
      { pid: 640, localPort: 50005, remoteIp: "1.1.1.5", remotePort: 443 },
    ]);
    src.close();
  });

  test("a root missing from the listing still has its fds read", () => {
    const rec = newRec();
    const s = state([
      [ROOT, { ppid: 1, fds: [tcp(3, 50001, "1.1.1.1")] }],
      [610, { ppid: ROOT, fds: [tcp(3, 50002, "1.1.1.2")] }],
    ]);
    s.listing = [610];
    const src = openOk(s, rec);
    expect(src.poll()).toHaveLength(2);
    src.close();
  });

  test("grows the PID buffer while the listing fills it, and keeps the grown buffer", () => {
    const rec = newRec();
    const entries: [number, FakeProc][] = [[ROOT, { ppid: 1 }]];
    for (let pid = 1000; pid < 1000 + 9000; pid++) entries.push([pid, { ppid: 1 }]);
    // The descendant is LAST in the listing: a truncated list misses it.
    entries.push([20_000, { ppid: ROOT, fds: [tcp(3, 50002, "1.1.1.2")] }]);
    const s = state(entries);
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([
      { pid: 20_000, localPort: 50002, remoteIp: "1.1.1.2", remotePort: 443 },
    ]);
    const sizes = [...rec.listSizes];
    expect(sizes.length).toBeGreaterThan(1);
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]).toBeGreaterThan(sizes[i - 1] ?? 0);
    const final = sizes.at(-1) ?? 0;
    expect(final).toBeGreaterThan(entries.length * 4);
    rec.listSizes.length = 0;
    src.poll();
    expect(rec.listSizes).toEqual([final]);
    src.close();
  });

  test("grows the fd buffer for a process with many fds", () => {
    const rec = newRec();
    const fds: FakeFd[] = [];
    for (let fd = 0; fd < 3000; fd++) fds.push({ fd, type: PROX_FDTYPE_VNODE });
    fds.push(tcp(3000, 50001, "1.1.1.1"));
    const s = state([[ROOT, { ppid: 1, fds }]]);
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([
      { pid: ROOT, localPort: 50001, remoteIp: "1.1.1.1", remotePort: 443 },
    ]);
    expect(rec.fdListSizes.length).toBeGreaterThan(1);
    expect(rec.fdListSizes.at(-1) ?? 0).toBeGreaterThan(fds.length * FDINFO_BYTES);
    src.close();
  });

  test("poll throws when the PID list cannot be read", () => {
    for (const rc of [-1, 0]) {
      const rec = newRec();
      const s = state([[ROOT, { ppid: 1 }]]);
      s.listRc = rc;
      const src = openOk(s, rec);
      expect(() => src.poll()).toThrow(/proc_listpids/);
      src.close();
    }
  });
});
