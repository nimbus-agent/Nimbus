import { describe, expect, test } from "bun:test";
import {
  EXT,
  est,
  type FakeProcess,
  newRec,
  PROFILE,
  setupWin32ConnectionsTests,
  state,
} from "./testing/win32-connections.test-helpers.ts";
import { openWin32ConnectionSource } from "./win32-connections.ts";

const { fakeOpen, openOk } = setupWin32ConnectionsTests();

// ---------------------------------------------------------------------------------------------
// Unit tests (any host)
// ---------------------------------------------------------------------------------------------

describe("openWin32ConnectionSource (fake Win32)", () => {
  test("caches the verdict while a PID stays in the table, and judges a returning PID again", () => {
    const rec = newRec();
    const procs = new Map<number, FakeProcess>([[100, { creation: 1n, container: EXT }]]);
    const s = state({ procs, v4: [est(100, 50001, "140.82.112.5")] });
    const src = openOk(s, rec);
    for (let i = 0; i < 3; i++) expect(src.poll()).toHaveLength(1);
    // The token is read once; the process is opened every poll only for its creation time.
    expect(rec.openToken).toEqual([100]);

    // The PID leaves the table...
    s.v4 = [];
    expect(src.poll()).toEqual([]);
    // ...and comes back as a different process (recycled PID, new creation time, no container).
    procs.set(100, { creation: 9n, container: null });
    s.v4 = [est(100, 50002, "140.82.112.5")];
    expect(src.poll()).toEqual([]);
    expect(rec.openToken).toEqual([100, 100]);

    // Leaving the table drops the entry outright, whatever the creation time on return: memory is
    // bounded by the PIDs in the current table, not by every PID ever seen.
    s.v4 = [];
    src.poll();
    s.v4 = [est(100, 50003, "140.82.112.5")];
    src.poll();
    expect(rec.openToken).toEqual([100, 100, 100]);
    src.close();
  });

  test("a PID recycled while it stays in the table is judged again by its creation time", () => {
    const rec = newRec();
    const procs = new Map<number, FakeProcess>([[100, { creation: 1n, container: null }]]);
    const s = state({ procs, v4: [est(100, 50001, "140.82.112.5")] });
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([]);
    procs.set(100, { creation: 2n, container: EXT });
    s.v4 = [est(100, 50002, "140.82.112.5")];
    expect(src.poll()).toEqual([
      { pid: 100, localPort: 50002, remoteIp: "140.82.112.5", remotePort: 443 },
    ]);
    expect(rec.openToken).toEqual([100, 100]);
    src.close();
  });

  test("a process that cannot be opened is not attributed and not cached", () => {
    const rec = newRec();
    const procs = new Map<number, FakeProcess>([
      [100, { creation: 1n, container: EXT, openable: false }],
    ]);
    const s = state({ procs, v4: [est(100, 50001, "140.82.112.5")] });
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([]);
    procs.set(100, { creation: 1n, container: EXT });
    expect(src.poll()).toHaveLength(1);
    expect(rec.openProcess).toEqual([100, 100]);
    src.close();
  });

  test("a process whose token cannot be read is not attributed and not cached", () => {
    const rec = newRec();
    const procs = new Map<number, FakeProcess>([
      [100, { creation: 1n, container: EXT, tokenReadable: false }],
    ]);
    const s = state({ procs, v4: [est(100, 50001, "140.82.112.5")] });
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([]);
    procs.set(100, { creation: 1n, container: EXT });
    expect(src.poll()).toHaveLength(1);
    src.close();
  });

  test("judges each PID once per poll and skips PID 0", () => {
    const rec = newRec();
    const s = state({
      procs: new Map([[100, { creation: 1n, container: EXT }]]),
      v4: [est(100, 50001, "1.1.1.1"), est(100, 50002, "1.1.1.2"), est(0, 50003, "1.1.1.3")],
    });
    const src = openOk(s, rec);
    expect(src.poll()).toHaveLength(2);
    expect(rec.openProcess).toEqual([100]);
    src.close();
  });

  test("closes every process and token handle it opens", () => {
    const rec = newRec();
    const s = state({
      procs: new Map([
        [100, { creation: 1n, container: EXT }],
        [200, { creation: 2n, container: null }],
      ]),
      v4: [est(100, 50001, "1.1.1.1"), est(200, 50002, "1.1.1.2")],
    });
    const src = openOk(s, rec);
    src.poll();
    src.poll();
    src.close();
    expect(rec.handlesOpened.size).toBeGreaterThan(0);
    expect(new Set(rec.handlesClosed)).toEqual(rec.handlesOpened);
    expect(rec.handlesClosed).toHaveLength(rec.handlesOpened.size);
  });

  test("grows the table buffer when the table does not fit", () => {
    const rec = newRec();
    const s = state({
      procs: new Map([[100, { creation: 1n, container: EXT }]]),
      v4: [est(100, 50001, "1.1.1.1")],
      inflate: 1 << 20,
    });
    const src = openOk(s, rec);
    expect(src.poll()).toHaveLength(1);
    // First call too small for each family, second succeeds; the grown buffer is then kept.
    expect(rec.tableCalls).toEqual([2, 2, 23, 23]);
    src.poll();
    expect(rec.tableCalls).toEqual([2, 2, 23, 23, 2, 23]);
    src.close();
  });

  test("poll throws when the table cannot be read", () => {
    const rec = newRec();
    const src = openOk(state({ tableRc: 87 }), rec);
    expect(() => src.poll()).toThrow(/GetExtendedTcpTable/);
    src.close();
  });

  test("close frees the derived SID with FreeSid (never LocalFree) and closes every library once", () => {
    const rec = newRec();
    const src = openOk(state(), rec);
    expect(rec.derived).toHaveLength(1);
    src.close();
    src.close();
    expect(rec.freed).toEqual(rec.derived);
    expect(rec.localFreed).toEqual([]);
    expect([...rec.libsClosed].sort((a, b) => a.localeCompare(b))).toEqual([
      "advapi32.dll",
      "iphlpapi.dll",
      "kernel32.dll",
      "userenv.dll",
    ]);
    expect(() => src.poll()).toThrow(/closed/);
  });

  test("a library that will not load is an error, and the ones already loaded are closed", () => {
    const rec = newRec();
    const src = openWin32ConnectionSource({
      profileName: PROFILE,
      dlopen: fakeOpen(state({ missing: ["advapi32.dll"] }), rec),
    });
    expect(src).toEqual({ error: expect.stringContaining("advapi32.dll") });
    expect(rec.libsClosed.length).toBeGreaterThan(0);
    expect(rec.libsClosed).not.toContain("advapi32.dll");
  });

  test("a failed SID derivation is an error and closes the libraries", () => {
    const rec = newRec();
    const src = openWin32ConnectionSource({
      profileName: PROFILE,
      dlopen: fakeOpen(state({ deriveHr: 0x80070057 | 0 }), rec),
    });
    expect(src).toEqual({ error: expect.stringContaining("0x80070057") });
    expect(rec.libsClosed).toHaveLength(4);
    expect(rec.freed).toEqual([]);
  });
});
