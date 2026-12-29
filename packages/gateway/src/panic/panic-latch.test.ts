import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { assertNotPanicLatched, PANIC_LATCHED, PanicLatch } from "./panic-latch.ts";

const SRC = join(import.meta.dir, "..");

/**
 * Every production `.ts` source under `packages/gateway/src`, as a forward-slash relative path.
 * Excluded: `*.test.ts`, `*.test-*.ts` (test helpers) and `testing/` folders. Those are never
 * loaded by the gateway: `ipc/testing/lan-v2.test-helpers.ts` and
 * `ipc/testing/lan-forward-secrecy.test-helpers.ts` drive raw handshakes on purpose, to test the
 * server side, and are not a path a running gateway can take to a peer.
 */
function productionSources(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "testing" || name === "node_modules") continue;
      out.push(...productionSources(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.includes(".test-")) {
      out.push(relative(SRC, full).split("\\").join("/"));
    }
  }
  return out;
}

/**
 * The source with comments removed, so a name in a comment is not a caller: block comments that
 * open a line, whole-line `//` comments, and trailing ` // ` comments. A heuristic, not a parser:
 * a `/*` inside a string is left alone, but a string or template literal containing ` // ` loses
 * the rest of its line. Accepted because it can only miss a caller, and only in such unusual code.
 */
function code(rel: string): string {
  return readFileSync(join(SRC, rel), "utf8")
    .replaceAll(/^\s*\/\*[\s\S]*?\*\//gm, "")
    .replaceAll(/^\s*\/\/.*$/gm, "")
    .replaceAll(/\s\/\/\s.*$/gm, "");
}

/** Production files that CALL `fn` (call syntax, comments stripped), other than `definedIn`. */
function callersOf(sources: readonly string[], fn: string, definedIn: string): string[] {
  const call = new RegExp(`\\b${fn}\\s*\\(`);
  return sources.filter((rel) => rel !== definedIn && call.test(code(rel)));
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

  test("onTrip: each listener runs once at the trip, and not after it was taken back", () => {
    const latch = new PanicLatch();
    const ran: string[] = [];
    latch.onTrip(() => ran.push("a"));
    const takeBack = latch.onTrip(() => ran.push("taken back"));
    latch.onTrip(() => ran.push("b"));
    takeBack();
    expect(ran).toEqual([]);
    latch.trip();
    latch.trip();
    expect(ran).toEqual(["a", "b"]);
  });

  test("onTrip on a tripped latch runs the listener at once", () => {
    const latch = new PanicLatch();
    latch.trip();
    let ran = 0;
    latch.onTrip(() => ran++)();
    expect(ran).toBe(1);
  });

  test("a listener that throws keeps neither the latch open nor the others from running", () => {
    const latch = new PanicLatch();
    const ran: string[] = [];
    latch.onTrip(() => {
      throw new Error("cannot be ended");
    });
    latch.onTrip(() => {
      ran.push(latch.tripped ? "tripped" : "open");
    });
    expect(() => latch.trip()).not.toThrow();
    expect(ran).toEqual(["tripped"]);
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
    expect(callersOf(sources, "createInitiatorHandshake", "ipc/lan-session.ts")).toEqual([
      "ipc/lan-client.ts",
    ]);
  });

  test("the pair initiator has no production caller outside ipc/lan-pair-client.ts", () => {
    expect(callersOf(sources, "createPairInitiator", "ipc/lan-pair-session.ts")).toEqual([
      "ipc/lan-pair-client.ts",
    ]);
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
    // The mDNS provider gets it through `buildFederationRuntime`'s last argument.
    expect(
      /buildFederationRuntime\([^)]*ipcOpts\.panicLatch,?\s*\)/.test(
        code("platform/assemble/federation-boot.ts"),
      ),
    ).toBe(true);
    const chat = readFileSync(join(SRC, "platform", "assemble", "chatops-boot.ts"), "utf8");
    expect(chat.includes("panicLatch: ipcOpts.panicLatch")).toBe(true);
  });
});
