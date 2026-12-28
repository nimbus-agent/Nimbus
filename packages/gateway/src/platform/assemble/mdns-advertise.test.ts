import { describe, expect, test } from "bun:test";
import { MdnsDiscoveryProvider } from "../../federation/mdns-discovery-provider.ts";
import { PANIC_LATCHED, PanicLatch } from "../../panic/panic-latch.ts";
import { advertiseUnlessPanicked } from "./mdns-advertise.ts";

function recorder() {
  const debug: string[] = [];
  const warn: Array<{ fields: unknown; msg: string }> = [];
  return {
    debug,
    warn,
    log: () => ({
      debug: (msg: string) => {
        debug.push(msg);
      },
      warn: (fields: unknown, msg: string) => {
        warn.push({ fields, msg });
      },
    }),
  };
}

/** Collects every unhandled rejection raised while `run` and a few ticks after it execute. */
async function unhandledDuring(run: () => void): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onRejection);
  try {
    run();
    await Bun.sleep(20);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  return seen;
}

describe("advertiseUnlessPanicked", () => {
  test("a latch tripped before advertise: no unhandled rejection, one debug line, no warning", async () => {
    const latch = new PanicLatch();
    const published: unknown[] = [];
    const provider = new MdnsDiscoveryProvider(
      () => ({
        find: () => ({ stop: () => {} }),
        publish: (o) => {
          published.push(o);
        },
        destroy: () => {},
      }),
      latch,
    );
    await provider.start();
    latch.trip();
    const rec = recorder();
    const unhandled = await unhandledDuring(() => {
      void advertiseUnlessPanicked(provider, "nimbus-1", 7475, rec.log);
    });
    await provider.stop();
    expect(unhandled).toEqual([]);
    expect(published).toEqual([]);
    expect(rec.debug).toHaveLength(1);
    expect(rec.debug[0]).toContain(PANIC_LATCHED);
    expect(rec.warn).toEqual([]);
  });

  test("any other failure is logged as a warning with the error, and still resolves", async () => {
    const rec = recorder();
    const err = new Error("bonjour exploded");
    await expect(
      advertiseUnlessPanicked({ advertise: () => Promise.reject(err) }, "nimbus-1", 7475, rec.log),
    ).resolves.toBeUndefined();
    expect(rec.warn).toEqual([{ fields: { err }, msg: "federation: mDNS advertise failed" }]);
    expect(rec.debug).toEqual([]);
  });

  test("a successful advertise logs nothing and opens no logger", async () => {
    let opened = 0;
    await advertiseUnlessPanicked({ advertise: () => Promise.resolve() }, "nimbus-1", 7475, () => {
      opened++;
      return { debug: () => {}, warn: () => {} };
    });
    expect(opened).toBe(0);
  });
});
