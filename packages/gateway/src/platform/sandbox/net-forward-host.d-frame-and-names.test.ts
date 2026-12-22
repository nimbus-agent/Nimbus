import { describe, expect, test } from "bun:test";
import type { ForwardEntry, ForwardHostOptions } from "./net-forward-host.ts";
import {
  dns,
  dnsFrame,
  dnsQuery,
  type Harness,
  parseDnsReply,
  relay,
  SLOW,
  setupStartForwardHost,
  TYPE_A,
  tcpHeader,
  waitFor,
} from "./testing/net-forward-host.test-helpers.ts";

const TYPE_AAAA = 28;

// This code runs only on Linux, so the real-socket tests do too.
describe.skipIf(process.platform !== "linux")("startForwardHost", () => {
  const { ENTRY, start } = setupStartForwardHost();

  describe("the D frame", () => {
    async function expectClosedWithoutReply(frame: Uint8Array): Promise<void> {
      const h = start();
      const c = await h.client();
      c.socket.write(frame);
      await waitFor("the close", c.isClosed);
      expect(c.bytes()).toHaveLength(0);
      expect(h.logs).toEqual([]);
    }

    test(
      "a zero length closes",
      () => expectClosedWithoutReply(Uint8Array.from([0x44, 0, 0, 0, 0])),
      SLOW,
    );

    test(
      "a nonzero index closes",
      () =>
        expectClosedWithoutReply(
          Uint8Array.from([0x44, 0, 1, ...dnsFrame(dnsQuery("a.example.com", TYPE_A)).subarray(3)]),
        ),
      SLOW,
    );

    test(
      "bytes past the stated length close",
      () =>
        expectClosedWithoutReply(
          Uint8Array.from([...dnsFrame(dnsQuery("a.example.com", TYPE_A)), 7]),
        ),
      SLOW,
    );

    test(
      "a malformed datagram closes",
      () => expectClosedWithoutReply(Uint8Array.from([0x44, 0, 0, 0, 3, 1, 2, 3])),
      SLOW,
    );

    test(
      "a stream past the longest datagram closes",
      async () => {
        // The bound is out of reach, so only the length rule can close this.
        const h = start({ headerTimeoutMs: 600_000 });
        const c = await h.client();
        c.socket.write(Uint8Array.from([0x44, 0, 0, 0xff, 0xff]));
        const chunk = new Uint8Array(16 * 1024);
        const deadline = Date.now() + 45_000;
        while (!c.isClosed()) {
          if (Date.now() > deadline) throw new Error("the host never closed the long stream");
          c.socket.write(chunk);
          await Bun.sleep(1);
        }
        expect(c.bytes()).toHaveLength(0);
      },
      SLOW,
    );

    test(
      "a frame split across writes still works",
      async () => {
        const h = start();
        const c = await h.client();
        const frame = dnsFrame(dnsQuery("api.example.com", TYPE_A));
        for (const part of [
          frame.subarray(0, 1),
          frame.subarray(1, 4),
          frame.subarray(4, 9),
          frame.subarray(9),
        ]) {
          c.socket.write(part);
          await Bun.sleep(5);
        }
        await waitFor("the close", c.isClosed);
        expect(parseDnsReply(c.bytes())).toEqual({ rcode: 0, address: "127.0.0.2" });
      },
      SLOW,
    );
  });

  describe("names", () => {
    const WILDCARD = "*.sharepoint.com";
    const SLOT = (loopbackIp: string): ForwardEntry => ({
      host: null,
      port: 443,
      trust: "first-party",
      loopbackIp,
    });
    const EXACT: ForwardEntry = {
      host: "tenant.sharepoint.com",
      port: 443,
      trust: "first-party",
      loopbackIp: "127.0.0.2",
    };
    const SLOTS = [SLOT("127.0.0.3"), SLOT("127.0.0.4")];

    function pool(over: Partial<ForwardHostOptions> = {}): Harness {
      return start({ entries: [EXACT, ...SLOTS], wildcards: [WILDCARD], ...over });
    }

    test(
      "an exact name gets its address, case-insensitively and with a trailing dot in the plan",
      async () => {
        const h = start({ entries: [{ ...ENTRY, host: "API.example.com." }] });
        expect(await dns(h, dnsQuery("api.EXAMPLE.com", TYPE_A))).toEqual({
          rcode: 0,
          address: "127.0.0.2",
        });
        expect(await dns(h, dnsQuery("api.example.com", TYPE_AAAA))).toEqual({
          rcode: 0,
          address: null,
        });
      },
      SLOW,
    );

    test(
      "A for a matching name takes the next slot, and the same name keeps it",
      async () => {
        const h = pool();
        expect((await dns(h, dnsQuery("a.sharepoint.com", TYPE_A))).address).toBe("127.0.0.3");
        expect((await dns(h, dnsQuery("b.sharepoint.com", TYPE_A))).address).toBe("127.0.0.4");
        expect((await dns(h, dnsQuery("a.sharepoint.com", TYPE_A))).address).toBe("127.0.0.3");
      },
      SLOW,
    );

    test(
      "AAAA first takes no slot, and a different name's A then gets the first free one",
      async () => {
        const h = pool();
        expect(await dns(h, dnsQuery("a.sharepoint.com", TYPE_AAAA))).toEqual({
          rcode: 0,
          address: null,
        });
        expect((await dns(h, dnsQuery("b.sharepoint.com", TYPE_A))).address).toBe("127.0.0.3");
      },
      SLOW,
    );

    test(
      "A for a name matching no wildcard: NXDOMAIN",
      async () => {
        const h = pool();
        expect((await dns(h, dnsQuery("sharepoint.com", TYPE_A))).rcode).toBe(3);
        expect((await dns(h, dnsQuery("a.b.sharepoint.com", TYPE_A))).rcode).toBe(3);
        expect((await dns(h, dnsQuery("a.sharepoint.com.evil.org", TYPE_A))).rcode).toBe(3);
        expect((await dns(h, dnsQuery("a.sharepoint.com", TYPE_A))).address).toBe("127.0.0.3");
      },
      SLOW,
    );

    test(
      "T on a slot after its name was assigned resolves that name and connects on 443",
      async () => {
        const h = pool();
        await dns(h, dnsQuery("a.sharepoint.com", TYPE_A));
        await relay(h, 1);
        expect(h.resolves).toEqual(["a.sharepoint.com"]);
        expect(h.connects).toEqual([["93.184.216.34", 443]]);
      },
      SLOW,
    );

    test(
      "a slot's name is held to the first-party column, and reported on close",
      async () => {
        const h = pool({ resolve: () => Promise.resolve(["127.0.0.1", "10.0.0.9"]) });
        await dns(h, dnsQuery("a.sharepoint.com", TYPE_A));
        const { c } = await relay(h, 1);
        expect(h.connects).toEqual([["10.0.0.9", 443]]);
        c.socket.terminate();
        await waitFor("the report", () => h.closed.length === 1);
        expect(h.closed[0]?.entry).toEqual({
          ...SLOTS[0],
          host: "a.sharepoint.com",
        } as ForwardEntry);
      },
      SLOW,
    );

    test(
      "T on an unassigned slot closes, and connect is never called",
      async () => {
        const h = pool();
        await dns(h, dnsQuery("a.sharepoint.com", TYPE_A));
        const c = await h.client();
        c.socket.write(tcpHeader(2));
        await waitFor("the close", c.isClosed);
        expect(h.resolves).toEqual([]);
        expect(h.connects).toEqual([]);
      },
      SLOW,
    );

    test(
      "T on a slot whose name no longer matches closes, and connect is never called",
      async () => {
        const wildcards = [WILDCARD];
        const h = pool({ wildcards });
        await dns(h, dnsQuery("a.sharepoint.com", TYPE_A));
        wildcards.length = 0;
        const c = await h.client();
        c.socket.write(tcpHeader(1));
        await waitFor("the close", c.isClosed);
        expect(h.resolves).toEqual([]);
        expect(h.connects).toEqual([]);
      },
      SLOW,
    );

    test(
      "an exact entry that also matches a wildcard is answered from the exact entry",
      async () => {
        const h = pool();
        expect((await dns(h, dnsQuery("tenant.sharepoint.com", TYPE_A))).address).toBe("127.0.0.2");
        expect((await dns(h, dnsQuery("a.sharepoint.com", TYPE_A))).address).toBe("127.0.0.3");
      },
      SLOW,
    );

    test(
      "a name past the pool: SERVFAIL to A and AAAA, one log line, and the rest keep working",
      async () => {
        const entries = Array.from({ length: 48 }, (_, i) => SLOT(`127.0.1.${String(i + 1)}`));
        const h = start({ entries, wildcards: [WILDCARD] });
        for (let i = 0; i < 48; i += 1) {
          const reply = await dns(h, dnsQuery(`n${String(i)}.sharepoint.com`, TYPE_A));
          expect(reply.address).toBe(`127.0.1.${String(i + 1)}`);
        }
        expect(await dns(h, dnsQuery("late.sharepoint.com", TYPE_A))).toEqual({
          rcode: 2,
          address: null,
        });
        expect(await dns(h, dnsQuery("late.sharepoint.com", TYPE_AAAA))).toEqual({
          rcode: 2,
          address: null,
        });
        expect(h.logs).toHaveLength(1);
        expect(h.logs[0]).toContain("late.sharepoint.com");
        expect(h.logs[0]).toContain("wildcard pool full");
        for (let i = 0; i < 48; i += 1) {
          const name = `n${String(i)}.sharepoint.com`;
          expect((await dns(h, dnsQuery(name, TYPE_A))).address).toBe(`127.0.1.${String(i + 1)}`);
          expect(await dns(h, dnsQuery(name, TYPE_AAAA))).toEqual({ rcode: 0, address: null });
        }
        expect(h.logs).toHaveLength(1);
      },
      SLOW,
    );
  });
});
