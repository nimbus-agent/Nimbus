import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import type { AvailableUpdateCli, UpdateApplyResultCli } from "./extension.ts";
import {
  runExtensionUpdateWithCaller,
  setupExtensionTests,
} from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

describe("runExtensionUpdateWithCaller — list mode (no id)", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
    clearFixture();
  });

  function makeUpdate(overrides: Partial<AvailableUpdateCli> = {}): AvailableUpdateCli {
    return {
      id: "ext-a",
      displayName: "Extension A",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      channel: "stable",
      publisherStatus: "verified",
      verificationStatus: "verified",
      sourceRegistry: "main",
      ...overrides,
    };
  }

  test("no id → calls checkForUpdates; empty list prints 'No updates available'", async () => {
    const stdoutChunks: string[] = [];
    const code = await runExtensionUpdateWithCaller({
      args: [],
      caller: async () => [],
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdoutChunks.join("")).toContain("No updates available");
  });

  test("no id → non-empty list prints rows", async () => {
    const stdoutChunks: string[] = [];
    const code = await runExtensionUpdateWithCaller({
      args: [],
      caller: async () => [makeUpdate()],
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdoutChunks.join("")).toContain("ext-a");
    expect(stdoutChunks.join("")).toContain("1.0.0");
    expect(stdoutChunks.join("")).toContain("1.1.0");
    expect(stdoutChunks.join("")).toContain("from main");
    expect(stdoutChunks.join("")).not.toContain("publisher key changed");
  });

  test("a publisher_key_conflict row carries a 'publisher key changed' marker", async () => {
    const stdoutChunks: string[] = [];
    await runExtensionUpdateWithCaller({
      args: [],
      caller: async () => [
        makeUpdate({ verificationStatus: "publisher_key_conflict", publisherStatus: "unverified" }),
      ],
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(stdoutChunks.join("")).toBe(
      "ext-a\t1.0.0 → 1.1.0\t[stable]\tfrom main\tpublisher key changed\n",
    );
  });

  test("a row labels the SIGNATURE, and names a verified publisher when there is one (R6)", async () => {
    const stdoutChunks: string[] = [];
    await runExtensionUpdateWithCaller({
      args: [],
      caller: async () => [
        {
          ...makeUpdate(),
          verifiedPublisher: { github: "acme-dev", verifiedAt: "2026-10-20T00:00:00Z" },
        },
        makeUpdate({
          id: "ext-b",
          verificationStatus: "signature_failed",
          publisherStatus: "unverified",
        }),
      ],
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    const out = stdoutChunks.join("");
    expect(out).toContain(
      "ext-a\t1.0.0 → 1.1.0\t[stable]\tfrom main\tsignature verified\t✓ @acme-dev\n",
    );
    expect(out).toContain("ext-b\t1.0.0 → 1.1.0\t[stable]\tfrom main\tsignature failed\n");
    expect(out).not.toContain("publisher: verified");
    expect(out).not.toMatch(/\tverified\t/);
  });

  // The fixture is copied from `LIST_QUALITY_CHANGE` in
  // `packages/gateway/src/extensions/auto-update-rpc.test.ts`, the test that proves the shape
  // `extension.checkForUpdates` serves.
  const GATEWAY_QUALITY_CHANGE = {
    state: "compared",
    from: { score: 92, cases: 100, passed: 92 },
    to: { score: 71, cases: 100, passed: 71 },
    delta: -21,
    text: "quality 92 → 71 (-21)",
  };

  test("a row states the score change the gateway worded, and never computes one", async () => {
    const out: string[] = [];
    await runExtensionUpdateWithCaller({
      args: [],
      caller: async () => [
        { ...makeUpdate(), qualityChange: GATEWAY_QUALITY_CHANGE },
        makeUpdate({ id: "ext-b" }),
      ],
      writeStdout: (s) => out.push(s),
      writeStderr: () => {},
    });
    const text = out.join("");
    expect(text).toContain(
      "ext-a\t1.0.0 → 1.1.0\t[stable]\tfrom main\tsignature verified\tquality 92 → 71 (-21)\n",
    );
    expect(text).toContain("ext-b\t1.0.0 → 1.1.0\t[stable]\tfrom main\tsignature verified\n");
  });

  test("a control character in the gateway's text never reaches the terminal", async () => {
    const out: string[] = [];
    await runExtensionUpdateWithCaller({
      args: [],
      caller: async () => [
        {
          ...makeUpdate(),
          qualityChange: { ...GATEWAY_QUALITY_CHANGE, text: "q\u001b[2Jx\nfake" },
        },
      ],
      writeStdout: (s) => out.push(s),
      writeStderr: () => {},
    });
    expect(out.join("")).not.toContain("\u001b");
    expect(out.join("").trim().split("\n")).toHaveLength(1);
  });

  test("--json carries the structured comparison with both sides", async () => {
    const out: string[] = [];
    await runExtensionUpdateWithCaller({
      args: ["--json"],
      caller: async () => [{ ...makeUpdate(), qualityChange: GATEWAY_QUALITY_CHANGE }],
      writeStdout: (s) => out.push(s),
      writeStderr: () => {},
    });
    const parsed = JSON.parse(out.join("").trim()) as AvailableUpdateCli[];
    expect(parsed[0]?.qualityChange).toEqual(GATEWAY_QUALITY_CHANGE);
  });

  test("--json flag prints JSON array", async () => {
    const stdoutChunks: string[] = [];
    const code = await runExtensionUpdateWithCaller({
      args: ["--json"],
      caller: async () => [makeUpdate()],
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(stdoutChunks.join("").trim()) as AvailableUpdateCli[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]?.id).toBe("ext-a");
  });

  test("--check flag passes force:true to checkForUpdates caller", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    await runExtensionUpdateWithCaller({
      args: ["--check"],
      caller: async (_method, params) => {
        capturedParams = params as Record<string, unknown>;
        return [];
      },
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(capturedParams?.["force"]).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runExtensionUpdateWithCaller — applyExtensionUpdate
// ---------------------------------------------------------------------------
describe("runExtensionUpdateWithCaller — apply mode (with id)", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
    clearFixture();
  });
  function makeUpdate(overrides: Partial<AvailableUpdateCli> = {}): AvailableUpdateCli {
    return {
      id: "ext-a",
      displayName: "Extension A",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      channel: "stable",
      publisherStatus: "verified",
      verificationStatus: "verified",
      sourceRegistry: "main",
      ...overrides,
    };
  }

  function makeApplyResult(overrides: Partial<UpdateApplyResultCli> = {}): UpdateApplyResultCli {
    return { applied: true, ...overrides };
  }

  test("no cached update for id returns 1 with error message", async () => {
    const stderrChunks: string[] = [];
    // caller returns empty list → entry not found
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-b"],
      caller: async () => [],
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("ext-b");
  });

  test("applied=true prints success message with toVersion and returns 0", async () => {
    const stdoutChunks: string[] = [];
    let callCount = 0;
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-a"],
      caller: async (_method, _params) => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        return makeApplyResult();
      },
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdoutChunks.join("")).toContain("updated ext-a to 1.1.0");
  });

  test("applied=true with jobId includes jobId in output", async () => {
    const stdoutChunks: string[] = [];
    let callCount = 0;
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-a"],
      caller: async () => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        return makeApplyResult({ jobId: "job-123" });
      },
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    expect(stdoutChunks.join("")).toContain("job-123");
  });

  test("--to flag overrides toVersion", async () => {
    let applyParams: Record<string, unknown> | undefined;
    let callCount = 0;
    await runExtensionUpdateWithCaller({
      args: ["ext-a", "--to", "2.0.0"],
      caller: async (_method, params) => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        applyParams = params as Record<string, unknown>;
        return makeApplyResult();
      },
      writeStdout: () => {},
      writeStderr: () => {},
    });
    expect(applyParams?.["toVersion"]).toBe("2.0.0");
  });

  test("applied=false prints failure reason and returns 1", async () => {
    const stderrChunks: string[] = [];
    let callCount = 0;
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-a"],
      caller: async () => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        return makeApplyResult({ applied: false, reason: "signature_failed" });
      },
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("signature_failed");
  });

  test("applied=false with hint includes hint in stderr", async () => {
    const stderrChunks: string[] = [];
    let callCount = 0;
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-a"],
      caller: async () => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        return makeApplyResult({ applied: false, reason: "err", hint: "re-run sync" });
      },
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("re-run sync");
  });

  test("applied=false without reason prints 'unknown'", async () => {
    const stderrChunks: string[] = [];
    let callCount = 0;
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-a"],
      caller: async () => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        return makeApplyResult({ applied: false });
      },
      writeStdout: () => {},
      writeStderr: (s) => stderrChunks.push(s),
    });
    expect(code).toBe(1);
    expect(stderrChunks.join("")).toContain("unknown");
  });

  test("--json flag with applied=true returns 0 and JSON output", async () => {
    const stdoutChunks: string[] = [];
    let callCount = 0;
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-a", "--json"],
      caller: async () => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        return makeApplyResult();
      },
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(stdoutChunks.join("").trim()) as UpdateApplyResultCli;
    expect(parsed.applied).toBe(true);
  });

  test("--json flag with applied=false returns 1 and JSON output", async () => {
    const stdoutChunks: string[] = [];
    let callCount = 0;
    const code = await runExtensionUpdateWithCaller({
      args: ["ext-a", "--json"],
      caller: async () => {
        callCount += 1;
        if (callCount === 1) return [makeUpdate()];
        return makeApplyResult({ applied: false });
      },
      writeStdout: (s) => stdoutChunks.push(s),
      writeStderr: () => {},
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(stdoutChunks.join("").trim()) as UpdateApplyResultCli;
    expect(parsed.applied).toBe(false);
  });
});
