import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  fakeSandbox,
  type SpawnCall,
} from "../../connectors/lazy-mesh/iac-cost-runner.test-helpers.ts";
import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { type RuntimeLayout, selfSpawn } from "../../platform/runtime-layout.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import {
  createPdfExtractRunner,
  PDF_CHAR_BUDGET,
  PDF_MAX_PAGES,
  type PdfExtractRunner,
} from "./pdf-extract-runner.ts";

const COMPILED: RuntimeLayout = {
  execPath: "/opt/nimbus/nimbus-gateway",
  moduleDir: "/$bunfs/root",
  gatewayEntry: "",
};
const DEV_TREE: RuntimeLayout = {
  execPath: "/usr/local/bin/bun",
  moduleDir: "/repo/packages/gateway/src/platform",
  gatewayEntry: "/repo/packages/gateway/src/index.ts",
};
const REPLY = JSON.stringify({ text: "hello", numPages: 1, pagesRead: 1, stoppedEarly: false });
const BYTES = new TextEncoder().encode("%PDF-1.7 fake");
const UNAVAILABLE = { ok: false, error: "extract_unavailable" } as const;
const FAILED = { ok: false, error: "extract_failed" } as const;

let root: string;
let sandboxDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-pdf-extract-"));
  sandboxDir = join(root, "sandbox");
  mkdirSync(sandboxDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const runRoot = (): string => join(root, "clip-pdf-runs");

function runner(
  sandbox: SandboxRunner | undefined,
  over: Partial<Parameters<typeof createPdfExtractRunner>[0]> = {},
): PdfExtractRunner {
  return createPdfExtractRunner({
    sandbox,
    paths: { sandboxDir },
    runtimeReadPaths: () => ["/opt/nimbus"],
    layout: COMPILED,
    ...over,
  });
}

/** Reads what the runner wrote to the child's stdin; resolves once it has been ended. */
function stdinOf(call: SpawnCall): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  call.child.stdin.on("data", (c: Buffer) => chunks.push(c));
  return new Promise((resolve) => call.child.stdin.on("end", () => resolve(Buffer.concat(chunks))));
}

describe("canConfine", () => {
  test("the budget is twice the web-clip body cap", () => {
    expect(PDF_CHAR_BUDGET).toBe(32_768);
    expect(PDF_MAX_PAGES).toBe(500);
  });

  test("a dev-tree gateway names the compiled-binary reason and never spawns", async () => {
    const sb = fakeSandbox((c) => c.child.finish(0, REPLY));
    const r = runner(sb, { layout: DEV_TREE });
    expect(r.canConfine()).toBe("PDF extraction runs only in the compiled gateway binary");
    expect(await r.extract(BYTES)).toEqual(UNAVAILABLE);
    expect(sb.calls).toHaveLength(0);
  });

  test("no sandbox runner is a reason", async () => {
    const r = runner(undefined);
    expect(r.canConfine()).toBe("no sandbox runner");
    expect(await r.extract(BYTES)).toEqual(UNAVAILABLE);
  });

  test("the sandbox's refusal is the reason, and spawn is never called", async () => {
    const sb = fakeSandbox((c) => c.child.finish(0, REPLY), { confine: "no AppContainer" });
    const r = runner(sb);
    expect(r.canConfine()).toBe("no AppContainer");
    expect(await r.extract(BYTES)).toEqual(UNAVAILABLE);
    expect(sb.calls).toHaveLength(0);
  });

  test("a confinable compiled gateway answers null", () => {
    expect(runner(fakeSandbox(() => {})).canConfine()).toBeNull();
  });
});

describe("extract", () => {
  test("spawns the role under a no-network, no-write policy and returns the reply", async () => {
    let written: Promise<Uint8Array> | undefined;
    const sb = fakeSandbox((c) => {
      written = stdinOf(c);
      void written.then(() => c.child.finish(0, REPLY));
    });
    const r = await runner(sb).extract(BYTES);
    expect(r).toEqual({ ok: true, text: "hello", numPages: 1, pagesRead: 1, stoppedEarly: false });

    const call = sb.calls[0] as SpawnCall;
    const expected = selfSpawn(
      "pdf",
      ["--max-pages", "500", "--max-chars", String(PDF_CHAR_BUDGET)],
      COMPILED,
    );
    expect([call.cmd, call.args]).toEqual([expected.command, expected.args]);
    expect(call.opts.policy.id.startsWith("clip-pdf.")).toBe(true);
    expect(call.opts.policy.permissions).toEqual({
      network: [],
      filesystem: { read: ["/opt/nimbus"], write: [] },
    });
    expect(call.opts.releaseGrantsOnExit).toBe(true);
    expect(call.opts.env).toEqual(extensionProcessEnv({}));
    expect(call.opts.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(dirname(call.opts.cwd)).toBe(runRoot());
    expect(Buffer.from(await (written as Promise<Uint8Array>))).toEqual(Buffer.from(BYTES));
    expect(existsSync(call.opts.cwd)).toBe(false);
  });

  test("the run dir exists and is empty while the child runs", async () => {
    let seen: string[] | undefined;
    const sb = fakeSandbox((c) => {
      seen = readdirSync(c.opts.cwd);
      c.child.finish(0, REPLY);
    });
    await runner(sb).extract(BYTES);
    expect(seen).toEqual([]);
  });

  test("a timeout sends SIGTERM, then SIGKILL after the grace, and is extract_failed", async () => {
    const sb = fakeSandbox((c) => {
      c.child.onKill = (s) => {
        if (s === "SIGKILL") c.child.finish(null);
      };
    });
    const r = await runner(sb, { timeoutMs: 20, killGraceMs: 20 }).extract(BYTES);
    expect(r).toEqual(FAILED);
    expect((sb.calls[0] as SpawnCall).child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(readdirSync(runRoot())).toEqual([]);
  });

  test("stdout over the cap is SIGKILL and extract_failed", async () => {
    const sb = fakeSandbox((c) => {
      c.child.onKill = () => c.child.finish(null);
      c.child.stdout.write("x".repeat(64));
    });
    const r = await runner(sb, { maxStdoutBytes: 32 }).extract(BYTES);
    expect(r).toEqual(FAILED);
    expect((sb.calls[0] as SpawnCall).child.signals).toEqual(["SIGKILL"]);
    expect(readdirSync(runRoot())).toEqual([]);
  });

  test("a non-zero exit is extract_failed even with a valid reply", async () => {
    const sb = fakeSandbox((c) => c.child.finish(1, REPLY));
    expect(await runner(sb).extract(BYTES)).toEqual(FAILED);
    expect(readdirSync(runRoot())).toEqual([]);
  });

  test("a spawn error is extract_failed", async () => {
    const sb = fakeSandbox((c) => c.child.emit("error", new Error("ENOENT")));
    expect(await runner(sb).extract(BYTES)).toEqual(FAILED);
    expect(readdirSync(runRoot())).toEqual([]);
  });

  test("a spawn that throws is extract_failed and the run dir is removed", async () => {
    const sb: SandboxRunner = {
      ...fakeSandbox(() => {}),
      spawn: () => {
        throw new Error("spawn failed");
      },
    };
    expect(await runner(sb).extract(BYTES)).toEqual(FAILED);
    expect(readdirSync(runRoot())).toEqual([]);
  });

  test("hostile output is extract_failed", async () => {
    const sb = fakeSandbox((c) => c.child.finish(0, '{"text":1}'));
    expect(await runner(sb).extract(BYTES)).toEqual(FAILED);
  });
});

describe("killAll", () => {
  test("kills a live child, and a later extract is refused without spawning", async () => {
    let live: SpawnCall | undefined;
    const sb = fakeSandbox((c) => {
      live = c;
      c.child.onKill = () => c.child.finish(null);
    });
    const r = runner(sb);
    const pending = r.extract(BYTES);
    while (live === undefined) await new Promise((res) => setTimeout(res, 2));
    await r.killAll();
    expect((live as SpawnCall).child.signals).toEqual(["SIGKILL"]);
    expect(await pending).toEqual(FAILED);
    expect(readdirSync(runRoot())).toEqual([]);
    expect(await r.extract(BYTES)).toEqual(UNAVAILABLE);
    expect(sb.calls).toHaveLength(1);
  });
});
