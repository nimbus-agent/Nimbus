/**
 * The Windows connection source.
 *
 * The first half drives `openWin32ConnectionSource` on ANY host through its `dlopen` seam: the fakes
 * below stand in for iphlpapi/userenv/advapi32/kernel32 and answer through the very pointers the
 * source passes, the way the real Win32 calls do (table bytes into the caller's buffer, a PSID and
 * handles into out-parameters, a SID pointer into the token-information buffer).
 *
 * The second half is the real thing on Windows: a child started through the real sandbox runner
 * (the AppContainer helper) opens connections to a declared host while an unsandboxed control
 * process does the same, and the source must find the child's and none of the control's.
 */

import { describe, expect, test } from "bun:test";
import {
  EXT,
  est,
  MIB_TCP_STATE_ESTAB,
  newRec,
  setupWin32ConnectionsTests,
  state,
} from "./testing/win32-connections.test-helpers.ts";
import { openWin32ConnectionSource } from "./win32-connections.ts";

const MIB_TCP_STATE_LISTEN = 2;

const { fakeOpen, openOk } = setupWin32ConnectionsTests();

const OTHER = "S-1-15-2-other";

// ---------------------------------------------------------------------------------------------
// Unit tests (any host)
// ---------------------------------------------------------------------------------------------

describe("openWin32ConnectionSource (fake Win32)", () => {
  test("returns only rows owned by a process whose token carries the derived SID", () => {
    const rec = newRec();
    const s = state({
      procs: new Map([
        [100, { creation: 1n, container: EXT }],
        [200, { creation: 2n, container: OTHER }],
        [300, { creation: 3n, container: null }],
      ]),
      v4: [
        est(100, 50001, "140.82.112.5"),
        est(200, 50002, "140.82.112.5"),
        est(300, 50003, "1.2.3.4"),
      ],
      v6: [
        {
          state: MIB_TCP_STATE_ESTAB,
          local: "2001:db8::5",
          lport: 50004,
          remote: "2606:50c0:8000:0:0:0:0:154",
          rport: 443,
          pid: 100,
        },
        {
          state: MIB_TCP_STATE_ESTAB,
          local: "::1",
          lport: 50005,
          remote: "2001:db8:0:0:1:0:0:1",
          rport: 8443,
          pid: 100,
        },
        {
          state: MIB_TCP_STATE_ESTAB,
          local: "::ffff:10.0.0.5",
          lport: 50006,
          remote: "::ffff:140.82.112.6",
          rport: 443,
          pid: 100,
        },
        {
          state: MIB_TCP_STATE_ESTAB,
          local: "::1",
          lport: 50007,
          remote: "2001:db8::9",
          rport: 80,
          pid: 200,
        },
      ],
    });
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([
      { pid: 100, localPort: 50001, remoteIp: "140.82.112.5", remotePort: 443 },
      { pid: 100, localPort: 50004, remoteIp: "2606:50c0:8000::154", remotePort: 443 },
      // RFC 5952: the FIRST of two equal zero runs is the one compressed.
      { pid: 100, localPort: 50005, remoteIp: "2001:db8::1:0:0:1", remotePort: 8443 },
      { pid: 100, localPort: 50006, remoteIp: "::ffff:140.82.112.6", remotePort: 443 },
    ]);
    // Both families are read on every poll.
    expect(rec.tableCalls).toEqual([2, 23]);
    src.close();
  });

  test("skips listeners and rows with no remote address", () => {
    const rec = newRec();
    const s = state({
      procs: new Map([[100, { creation: 1n, container: EXT }]]),
      v4: [
        {
          state: MIB_TCP_STATE_LISTEN,
          local: "0.0.0.0",
          lport: 8080,
          remote: "0.0.0.0",
          rport: 0,
          pid: 100,
        },
        // A listener whose remote field is not zero is still a listener.
        {
          state: MIB_TCP_STATE_LISTEN,
          local: "0.0.0.0",
          lport: 8081,
          remote: "9.9.9.9",
          rport: 0,
          pid: 100,
        },
        {
          state: MIB_TCP_STATE_ESTAB,
          local: "0.0.0.0",
          lport: 8082,
          remote: "0.0.0.0",
          rport: 0,
          pid: 100,
        },
        est(100, 50001, "140.82.112.5"),
      ],
      v6: [
        { state: MIB_TCP_STATE_LISTEN, local: "::", lport: 8080, remote: "::", rport: 0, pid: 100 },
        { state: MIB_TCP_STATE_ESTAB, local: "::", lport: 8083, remote: "::", rport: 0, pid: 100 },
      ],
    });
    const src = openOk(s, rec);
    expect(src.poll()).toEqual([
      { pid: 100, localPort: 50001, remoteIp: "140.82.112.5", remotePort: 443 },
    ]);
    src.close();
  });

  test("passes the profile name as a NUL-terminated UTF-16LE string", () => {
    const rec = newRec();
    const name = "nimbus-ext-com.example.ünï";
    const src = openWin32ConnectionSource({
      profileName: name,
      dlopen: fakeOpen(state({ deriveLabel: () => EXT }), rec),
    });
    expect("error" in src).toBe(false);
    // readWide decodes UTF-16LE code units up to the first NUL; a UTF-8 or unterminated buffer
    // would not round-trip the non-ASCII characters (or would throw).
    expect(rec.names).toEqual([name]);
    if (!("error" in src)) src.close();
  });
});
