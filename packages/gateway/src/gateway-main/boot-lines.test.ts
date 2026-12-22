import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { EmbeddingReadiness } from "../embedding/embedding-readiness.ts";
import type { SandboxRunner } from "../platform/sandbox/sandbox-runner.ts";
import { emitSandboxPostureBannerIfDegraded, logEmbeddingStateAtBind } from "./boot-lines.ts";

function captureWrites(stream: NodeJS.WriteStream): { text: () => string; restore: () => void } {
  const written: string[] = [];
  const spy = spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  });
  return { text: () => written.join(""), restore: () => spy.mockRestore() };
}

const runner = (over: {
  active: boolean;
  reason?: string | null;
  refused?: boolean;
}): SandboxRunner =>
  ({
    platform: "linux",
    isFullyActive: () => over.active,
    degradedReason: () => over.reason ?? null,
    ...(over.refused === undefined ? {} : { networkRefused: () => over.refused === true }),
  }) as unknown as SandboxRunner;

const tty = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  if (tty === undefined) delete (process.stderr as { isTTY?: boolean }).isTTY;
  else Object.defineProperty(process.stderr, "isTTY", tty);
});

function bannerFor(r: SandboxRunner, isTTY: boolean): string {
  Object.defineProperty(process.stderr, "isTTY", { value: isTTY, configurable: true });
  const err = captureWrites(process.stderr);
  restore = err.restore;
  emitSandboxPostureBannerIfDegraded(r);
  return err.text();
}

describe("emitSandboxPostureBannerIfDegraded", () => {
  test("a fully active sandbox prints nothing", () => {
    expect(bannerFor(runner({ active: true }), true)).toBe("");
  });

  test("a degraded sandbox on a terminal names the platform, the reason and the doc", () => {
    const banner = bannerFor(runner({ active: false, reason: "no helper" }), true);
    expect(banner).toContain("DEGRADED mode (linux)");
    expect(banner).toContain("no helper");
    expect(banner).toContain("docs/sandbox.md#platform-asymmetry");
  });

  test("a runner that gives no reason says unknown", () => {
    expect(bannerFor(runner({ active: false, refused: true }), true)).toContain("unknown");
  });

  test("off a terminal there is no banner, only the log line", () => {
    expect(bannerFor(runner({ active: false, reason: "no helper" }), false)).toBe("");
  });
});

describe("logEmbeddingStateAtBind", () => {
  function lineFor(over: Pick<EmbeddingReadiness, "state" | "reason">): string {
    const out = captureWrites(process.stdout);
    restore = out.restore;
    logEmbeddingStateAtBind({ elapsedMs: 0, model: null, dims: null, download: null, ...over });
    return out.text();
  }

  test("warming says what works meanwhile", () => {
    expect(lineFor({ state: "warming", reason: null })).toBe(
      "[gateway] embeddings: warming — semantic search activates when it finishes; everything else is available now\n",
    );
  });

  test("a state with a reason carries it, one without stands alone", () => {
    expect(lineFor({ state: "unavailable", reason: "no model" })).toBe(
      "[gateway] embeddings: unavailable (no model)\n",
    );
    restore?.();
    expect(lineFor({ state: "ready", reason: null })).toBe("[gateway] embeddings: ready\n");
  });
});
