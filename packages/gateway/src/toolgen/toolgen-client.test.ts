import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { THIS_BINARY_COVERAGE } from "../egress/egress-coverage.ts";
import { envelope, unreachableBroker } from "./testing/toolgen-client.test-helpers.ts";
import {
  buildToolSpawnSpec,
  ioFromSpawnedChild,
  type ToolChildIo,
  wireExitCallback,
  wireToolProtocol,
} from "./toolgen-client.ts";
import { ToolgenRegistry } from "./toolgen-registry.ts";
import { emitToolScript } from "./toolgen-stub.ts";
import type { ToolgenEnvelope } from "./toolgen-types.ts";

describe("buildToolSpawnSpec", () => {
  const spec = buildToolSpawnSpec(envelope, "/opt/nimbus/toolgen/tg_a");

  test("the script is IMPORTED via -e, never named as the entry point", () => {
    // `bun run <file>` fails under the Windows AppContainer with CouldntReadCurrentDirectory
    // (measured; see exec/exec-runtimes.ts). import() of a granted file works.
    expect(spec.args.join(" ")).toContain("-e");
    expect(spec.args.join(" ")).toContain("import(");
    expect(spec.args).not.toContain("run");
  });

  test("the command line stays far below the Windows 32767 limit regardless of body size", () => {
    expect([spec.command, ...spec.args].join(" ").length).toBeLessThan(4096);
  });

  test("the spawn goes through wrapServerSpec, so the sandbox policy env is set", () => {
    expect(spec.env["NIMBUS_SANDBOX_POLICY_JSON"]).toBeDefined();
    expect(JSON.parse(spec.env["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}")).toMatchObject({
      permissions: { network: [] },
    });
  });

  test("the file:// URL is built correctly on THIS platform, backslashes included on Windows", () => {
    // `pathToFileURL` (not manual string surgery) is what makes this correct on Windows: a
    // `C:\...` path needs its separators normalised AND its reserved characters percent-encoded
    // before it is a valid URL, and hand-rolling that is exactly the kind of thing that looks
    // right on POSIX and silently breaks on the other platform.
    const href = pathToFileURL(envelope.scriptPath).href;
    expect(spec.args.join(" ")).toContain(JSON.stringify(href));
  });
});

describe("coverage", () => {
  test("the tool class is per-call now that a generated tool can make a request", () => {
    expect(THIS_BINARY_COVERAGE.tool).toBe("per-call");
  });
});

describe("runtime round trip", () => {
  // An earlier review noted the emitted protocol's newline framing (emitToolScript writes a "\n"
  // terminator, wireToolProtocol's reader splits on one) was proven only by inspection — if the two
  // ever disagreed, the protocol would deadlock at runtime with no unit test noticing. This test
  // closes that gap by spawning a REAL generated script and driving a REAL describe/call round trip
  // through the production client code (`wireToolProtocol` + the exported `ioFromSpawnedChild`
  // adapter — the exact same functions `spawnGeneratedTool` itself calls).
  //
  // The child here is spawned directly with a raw `Bun.spawn([bunExe, "-e", "import(...)"])` —
  // deliberately NOT through `buildToolSpawnSpec` — because `buildToolSpawnSpec`'s output re-launches
  // this binary in the `__nimbus-sandbox` role, which WOULD invoke real OS-level sandbox confinement
  // (bwrap / sandbox-exec / AppContainer) the moment it's spawned, now that `spawnGeneratedTool`
  // spawns that wrapped spec plainly with no separate opt-out layer. Driving that from a unit test
  // is impractical and is not this test's job: Task 18 covers confinement. The point here is the
  // WIRE PROTOCOL, not the sandbox — so this test exercises everything downstream of the spawn
  // (`ioFromSpawnedChild` + `wireToolProtocol`) without exercising the spawn's OWN confinement.
  test("a real spawned child answers a real describe and a real call over the wire protocol", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-toolgen-roundtrip-"));
    try {
      const scriptPath = join(dir, "index.ts");
      writeFileSync(
        scriptPath,
        emitToolScript({
          toolId: "rt1",
          toolName: "Round Trip Tool",
          description: "adds two numbers",
          body: "return { ok: true, sum: (args.a ?? 0) + (args.b ?? 0) };",
          inputSchema: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
          },
        }),
      );

      const href = pathToFileURL(scriptPath).href;
      const child = Bun.spawn<"pipe", "pipe", "inherit">({
        cmd: [process.execPath, "-e", `await import(${JSON.stringify(href)});`],
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });

      const handle = wireToolProtocol(
        ioFromSpawnedChild(child),
        { ...envelope, scriptPath },
        unreachableBroker(),
      );
      try {
        const described = await handle.describe();
        expect(described).toEqual({
          name: "Round Trip Tool",
          description: "adds two numbers",
          inputSchema: {
            type: "object",
            properties: { a: { type: "number" }, b: { type: "number" } },
          },
        });

        const called = await handle.call({ a: 2, b: 3 });
        expect(called).toEqual({ ok: true, sum: 5 });
      } finally {
        // Belt and suspenders: handle.close() already kills+waits, but a failing assertion above
        // must not leave a child running either.
        await handle.close();
        child.kill();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("wireToolProtocol — a wedged child does not hang a call forever (minor: bounded request timeout)", () => {
  test("call() rejects once the given timeout elapses, when the child never replies", async () => {
    const io: ToolChildIo = {
      writeLine: () => {
        /* the "child" never writes a reply back */
      },
      onStdoutData: () => {},
      kill: () => {},
      waitExit: () => new Promise(() => {}), // never exits either, for this test's purposes
    };
    // A tiny override so the test doesn't wait out the real (60s) default.
    const handle = wireToolProtocol(io, envelope, unreachableBroker(), 25);
    await expect(handle.call({})).rejects.toThrow(/did not respond/);
  });

  test("a reply that DOES arrive before the timeout still resolves normally", async () => {
    let onData: ((chunk: Uint8Array) => void) | undefined;
    const io: ToolChildIo = {
      writeLine: (line) => {
        const msg = JSON.parse(line) as { id: string };
        // Reply immediately, well inside the timeout window.
        onData?.(
          new TextEncoder().encode(`${JSON.stringify({ id: msg.id, result: { ok: true } })}\n`),
        );
      },
      onStdoutData: (cb) => {
        onData = cb;
      },
      kill: () => {},
      waitExit: () => new Promise(() => {}),
    };
    const handle = wireToolProtocol(io, envelope, unreachableBroker(), 25);
    await expect(handle.call({})).resolves.toEqual({ ok: true });
  });
});

describe("wireExitCallback", () => {
  test("fires once, only once waitExit resolves — not before, not synchronously", async () => {
    let calls = 0;
    let resolveExit: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const io: ToolChildIo = {
      writeLine: () => {},
      onStdoutData: () => {},
      kill: () => {},
      waitExit: () => exited,
    };
    wireExitCallback(io, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
    resolveExit();
    await exited;
    // Flush the microtask queue so the `.then()` chained onto `exited` inside `wireExitCallback`
    // has had a turn to run.
    await Promise.resolve();
    expect(calls).toBe(1);
  });
});

describe("a generated tool's exit is observed and marks it terminated (load-bearing #3)", () => {
  // Deliberately NOT through `buildToolSpawnSpec` -- same reasoning as the "runtime round trip"
  // test above: sandbox confinement is `buildToolSpawnSpec`/Task 18's concern (covered by
  // `test/integration/toolgen/toolgen-network-denied.test.ts`), not this test's. This exercises
  // the REAL exit-detection code (`wireExitCallback`, over the REAL `ioFromSpawnedChild` adapter)
  // against a REAL, unsandboxed child that exits on its own -- proving the wiring a previous
  // review found had no production caller now actually observes a dead tool and updates a REAL
  // `ToolgenRegistry`, which is what makes `forSession`'s "live tools only" claim true.
  test("a child that exits on its own marks the tool terminated and it drops out of forSession", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-toolgen-exit-"));
    try {
      const scriptPath = join(dir, "index.mjs");
      // Exits immediately and on its own -- standing in for a crash, distinct from an
      // owner-initiated `close()`/`revoke()`, which this test does not call at all.
      writeFileSync(scriptPath, "process.exit(3);\n");

      const child = Bun.spawn<"pipe", "pipe", "inherit">({
        cmd: [
          process.execPath,
          "-e",
          `await import(${JSON.stringify(pathToFileURL(scriptPath).href)});`,
        ],
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      const io = ioFromSpawnedChild(child);

      const registry = new ToolgenRegistry();
      const toolEnvelope: ToolgenEnvelope = { ...envelope, scriptPath, sessionId: "s1" };
      registry.register(toolEnvelope, async () => {
        child.kill();
      });
      wireExitCallback(io, () => registry.markTerminated(toolEnvelope.artifact.toolId));
      // wireToolProtocol is not needed for this test's assertions, but wiring it mirrors what
      // `spawnGeneratedTool` actually does (broker requests would otherwise never be served).
      wireToolProtocol(io, toolEnvelope, unreachableBroker());

      expect(registry.forSession("s1")).toHaveLength(1);
      expect(registry.isTerminated(toolEnvelope.artifact.toolId)).toBe(false);

      await child.exited;
      // Flush the microtask queue for the `.then()` `wireExitCallback` chained onto `waitExit()`.
      await Promise.resolve();
      await Promise.resolve();

      expect(registry.isTerminated(toolEnvelope.artifact.toolId)).toBe(true);
      expect(registry.forSession("s1")).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("end-to-end: non-ASCII survives a REAL spawned child in both directions", () => {
  // The two decoding fixes sit on opposite ends of one pipe -- `wireToolProtocol` reads the
  // child's stdout, `emitToolScript` reads the gateway's stdin -- and each was tested in
  // isolation against a fake. This drives a real child so a mismatch between the two ends cannot
  // hide behind agreeing fakes. The argument is large enough to make a chunk split likely, and
  // the body echoes it back so a corruption on EITHER leg shows up in the assertion.
  test("a large non-ASCII argument round-trips through a real child unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-toolgen-utf8-"));
    try {
      const scriptPath = join(dir, "index.ts");
      writeFileSync(
        scriptPath,
        emitToolScript({
          toolId: "u1",
          toolName: "Unicode Tool",
          description: "échoes ünicode 🚀",
          body: "return { echoed: args.text, len: args.text.length };",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        }),
      );
      const child = Bun.spawn<"pipe", "pipe", "inherit">({
        cmd: [
          process.execPath,
          "-e",
          `await import(${JSON.stringify(pathToFileURL(scriptPath).href)});`,
        ],
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      const handle = wireToolProtocol(
        ioFromSpawnedChild(child),
        { ...envelope, scriptPath },
        unreachableBroker(),
      );
      try {
        // Long enough that the runtime is very likely to split it across pipe chunks, and mixed
        // 2-, 3- and 4-byte sequences so any tear lands inside a character rather than between.
        const text = "café 🚀 naïve 日本語 Ωμέγα ".repeat(400);
        const described = await handle.describe();
        expect(described.description).toBe("échoes ünicode 🚀");
        const called = (await handle.call({ text })) as { echoed: string; len: number };
        expect(called.echoed).toBe(text);
        expect(called.len).toBe(text.length);
        expect(called.echoed).not.toContain("�");
      } finally {
        await handle.close();
        child.kill();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
