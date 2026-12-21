import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { assertNotPanicLatched, PANIC_LATCHED, PanicLatch } from "./panic-latch.ts";

const SRC = join(import.meta.dir, "..");

/** Every non-test `.ts` source under `packages/gateway/src`, as a forward-slash relative path. */
function productionSources(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      // `testing/` folders hold test-only helpers (e.g. `ipc/testing/lan-v2.test-helpers.ts`).
      if (name === "testing" || name === "node_modules") continue;
      out.push(...productionSources(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.includes(".test-")) {
      out.push(relative(SRC, full).split("\\").join("/"));
    }
  }
  return out;
}

describe("PanicLatch", () => {
  test("starts untripped; trip() latches it for good", () => {
    const latch = new PanicLatch();
    expect(latch.tripped).toBe(false);
    latch.trip();
    expect(latch.tripped).toBe(true);
    latch.trip();
    expect(latch.tripped).toBe(true);
  });

  test("assertNotPanicLatched: absent or untripped passes, tripped throws panic_latched", () => {
    expect(() => assertNotPanicLatched(undefined)).not.toThrow();
    const latch = new PanicLatch();
    expect(() => assertNotPanicLatched(latch)).not.toThrow();
    latch.trip();
    expect(() => assertNotPanicLatched(latch)).toThrow(PANIC_LATCHED);
    expect(PANIC_LATCHED).toBe("panic_latched");
  });
});

describe("panic latch chokepoints (static)", () => {
  const sources = productionSources();

  test("the source walk finds the gateway tree", () => {
    expect(sources).toContain("ipc/lan-client.ts");
    expect(sources).toContain("platform/assemble.ts");
  });

  test("createInitiatorHandshake has no production caller outside ipc/lan-client.ts", () => {
    const callers = sources.filter((rel) => {
      if (rel === "ipc/lan-session.ts") return false; // the definition
      return /\bcreateInitiatorHandshake\b/.test(readFileSync(join(SRC, rel), "utf8"));
    });
    expect(callers).toEqual(["ipc/lan-client.ts"]);
  });

  test("the pair initiator has no production caller outside ipc/lan-pair-client.ts", () => {
    const callers = sources.filter((rel) => {
      if (rel === "ipc/lan-pair-session.ts") return false; // the definition
      return /\bcreatePairInitiator\b/.test(readFileSync(join(SRC, rel), "utf8"));
    });
    expect(callers).toEqual(["ipc/lan-pair-client.ts"]);
  });

  test("outboundPairHandshake is reached only through ipc/lan-client.ts (the latched wrapper)", () => {
    const importers = sources.filter((rel) =>
      /from\s+["'][^"']*lan-pair-client\.ts["']/.test(readFileSync(join(SRC, rel), "utf8")),
    );
    expect(importers).toEqual(["ipc/lan-client.ts"]);
  });

  test("exactly one production PanicLatch is constructed, and assembly hands it to ipcOpts", () => {
    const constructors = sources.filter((rel) =>
      /new PanicLatch\(/.test(readFileSync(join(SRC, rel), "utf8")),
    );
    expect(constructors).toEqual(["platform/assemble/panic-latch-boot.ts"]);
    const assemble = readFileSync(join(SRC, "platform", "assemble.ts"), "utf8");
    expect(assemble.match(/createGatewayPanicLatch\(\)/g) ?? []).toHaveLength(1);
    expect(assemble.includes("panicLatch: createGatewayPanicLatch(),")).toBe(true);
  });

  test("the LAN and ChatOps boots read the latch from ipcOpts, the one shared instance", () => {
    const fed = readFileSync(join(SRC, "platform", "assemble", "federation-boot.ts"), "utf8");
    expect(fed.includes("panicLatch: ipcOpts.panicLatch")).toBe(true);
    const chat = readFileSync(join(SRC, "platform", "assemble", "chatops-boot.ts"), "utf8");
    expect(chat.includes("panicLatch: ipcOpts.panicLatch")).toBe(true);
  });
});
