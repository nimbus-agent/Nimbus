import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { parseStatsArgs, runStats } from "./stats.ts";
import { DAY } from "./testing/stats.test-helpers.ts";

describe("parseStatsArgs", () => {
  test("defaults are 90d window and 1w bucket", () => {
    const a = parseStatsArgs(["mttr", "--service", "checkout-web"]);
    expect(a.metric).toBe("mttr");
    expect(a.service).toBe("checkout-web");
    expect(a.windowMs).toBe(90 * DAY);
    expect(a.bucketMs).toBe(7 * DAY);
  });

  // The trap this feature exists downstream of: the gateway's own parsers reject `w`.
  test("1w parses — proving the CLI parser is used, not the gateway's", () => {
    const a = parseStatsArgs(["mttr", "--service", "s", "--bucket", "1w"]);
    expect(a.bucketMs).toBe(7 * DAY);
  });

  test("--window and --bucket accept h and d too", () => {
    const a = parseStatsArgs(["mttr", "--service", "s", "--window", "48h", "--bucket", "24h"]);
    expect(a.windowMs).toBe(2 * DAY);
    expect(a.bucketMs).toBe(DAY);
  });

  test("a missing --service is an error", () => {
    expect(() => parseStatsArgs(["mttr"])).toThrow(/--service/);
  });

  test("a missing metric is an error", () => {
    expect(() => parseStatsArgs(["--service", "s"])).toThrow();
  });

  test("--json is recognised", () => {
    expect(parseStatsArgs(["mttr", "--service", "s", "--json"]).json).toBe(true);
    expect(parseStatsArgs(["mttr", "--service", "s"]).json).toBe(false);
  });

  test("an invalid duration is rejected with the offending value", () => {
    expect(() => parseStatsArgs(["mttr", "--service", "s", "--bucket", "1fortnight"])).toThrow(
      /1fortnight/,
    );
  });

  // `parse-since.ts` is shared with `nimbus query --since` and names `--since` in its
  // message. This command has no `--since` flag, so the raw message named a flag the user
  // could not have typed. The shared parser is deliberately unchanged; the wrapper re-throws.
  test("a bad duration names the flag that failed, never --since", () => {
    expect(() => parseStatsArgs(["mttr", "--service", "s", "--bucket", "1fortnight"])).toThrow(
      /--bucket/,
    );
    expect(() => parseStatsArgs(["mttr", "--service", "s", "--window", "soon"])).toThrow(
      /--window/,
    );
    let message = "";
    try {
      parseStatsArgs(["mttr", "--service", "s", "--bucket", "1fortnight"]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain("--since");
    expect(message).toContain("1fortnight");
  });

  test("no args at all is an error (metric undefined, not just '--'-prefixed)", () => {
    expect(() => parseStatsArgs([])).toThrow(/--service/);
  });

  test("a blank --service is an error", () => {
    expect(() => parseStatsArgs(["mttr", "--service", "   "])).toThrow(/--service/);
  });

  // `takeFlag` regression: a flag as the LAST token, or immediately followed by another
  // flag, must throw — never fall through to `?? DEFAULT_WINDOW` / `?? DEFAULT_BUCKET` and
  // silently run with a value the user never typed. Each case names the offending flag.
  describe("a flag present with no value throws, naming the flag", () => {
    test("terminal --window (nothing after it)", () => {
      expect(() => parseStatsArgs(["mttr", "--service", "s", "--window"])).toThrow(/--window/);
    });

    test("terminal --bucket (nothing after it)", () => {
      expect(() => parseStatsArgs(["mttr", "--service", "s", "--bucket"])).toThrow(/--bucket/);
    });

    test("terminal --service (nothing after it)", () => {
      expect(() => parseStatsArgs(["mttr", "--service"])).toThrow(/--service/);
    });

    test("--window immediately followed by another flag (--bucket 1w)", () => {
      expect(() =>
        parseStatsArgs(["mttr", "--service", "s", "--window", "--bucket", "1w"]),
      ).toThrow(/--window/);
    });
  });
});

// The known gap this task's brief calls out: `parseStatsArgs` tests alone cannot catch a
// forgotten `stats: runStats` registration in `COMMAND_HANDLERS` — every test above would
// still pass. These two assertions read the actual registration source rather than importing
// `index.ts` (which runs the CLI's top-level `await main()` on import), so a missing wire-up
// fails loudly here instead of silently shipping a command that does not exist.
describe("stats command registration", () => {
  test("commands/index.ts re-exports runStats", async () => {
    const src = await Bun.file(new URL("./index.ts", import.meta.url)).text();
    expect(src).toMatch(/export\s*\{\s*runStats\s*\}\s*from\s*["']\.\/stats\.ts["'];/);
  });

  test("the CLI entrypoint registers stats: runStats in COMMAND_HANDLERS", async () => {
    const src = await Bun.file(new URL("../index.ts", import.meta.url)).text();
    expect(src).toMatch(/\bimport\b[\s\S]*\brunStats\b/);
    expect(src).toMatch(/\bstats:\s*runStats\b/);
  });
});

describe("runStats", () => {
  const out = captureOutput();

  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });
  afterAll(() => {
    out.restore();
  });

  test("prints usage for no args / help / --help / -h", async () => {
    for (const argv of [[], ["help"], ["--help"], ["-h"]]) {
      out.reset();
      await runStats(argv);
      expect(out.stdout).toContain("nimbus stats");
      expect(out.stdout).toContain("--service");
    }
  });

  test("throws when the gateway is not running", async () => {
    setFixture({});
    await expect(runStats(["mttr", "--service", "checkout-web"])).rejects.toThrow(
      /Gateway is not running\. Start with: nimbus start/,
    );
  });

  test("sends resolved integer ms — never a duration string — to metrics.stats", async () => {
    const mock = createMockIpcClient([
      {
        metric: "mttr",
        service: "checkout-web",
        window: { since_ms: 0, until_ms: 90 * DAY },
        bucket_ms: 7 * DAY,
        points: [],
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runStats(["mttr", "--service", "checkout-web", "--bucket", "1w"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toEqual({
      method: "metrics.stats",
      params: {
        service: "checkout-web",
        metric: "mttr",
        window_ms: 90 * DAY,
        bucket_ms: 7 * DAY,
      },
    });
  });

  test("--json prints the response verbatim with no summary line", async () => {
    const payload = {
      metric: "mttr",
      service: "checkout-web",
      window: { since_ms: 0, until_ms: 7 * DAY },
      bucket_ms: 7 * DAY,
      points: [
        {
          start_ms: 0,
          end_ms: 7 * DAY,
          value: null,
          unit: "seconds_median",
          sample: 0,
          gap: "low_sample",
        },
      ],
    };
    const mock = createMockIpcClient([payload]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runStats(["mttr", "--service", "checkout-web", "--json"]);
    expect(JSON.parse(out.stdout)).toEqual(payload);
    expect(out.stdout).not.toContain("buckets had data");
  });

  test("throws on a malformed metrics.stats response", async () => {
    const mock = createMockIpcClient([{ oops: true }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await expect(runStats(["mttr", "--service", "checkout-web"])).rejects.toThrow(
      /Malformed metrics\.stats response/,
    );
  });

  test("throws when points is not an array", async () => {
    const mock = createMockIpcClient([
      {
        metric: "mttr",
        service: "checkout-web",
        window: { since_ms: 0, until_ms: 7 * DAY },
        bucket_ms: 7 * DAY,
        points: "not-an-array",
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await expect(runStats(["mttr", "--service", "checkout-web"])).rejects.toThrow(
      /Malformed metrics\.stats response/,
    );
  });

  test("throws when a point in the response has a malformed field", async () => {
    const mock = createMockIpcClient([
      {
        metric: "mttr",
        service: "checkout-web",
        window: { since_ms: 0, until_ms: 7 * DAY },
        bucket_ms: 7 * DAY,
        points: [
          { start_ms: 0, end_ms: 7 * DAY, value: "not-a-number", unit: "x", sample: 0, gap: null },
        ],
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await expect(runStats(["mttr", "--service", "checkout-web"])).rejects.toThrow(
      /Malformed metrics\.stats response/,
    );
  });

  // Each case breaks exactly ONE field of an otherwise valid series, so a validator that stopped
  // checking that field would render garbage rather than refuse.
  const VALID_SERIES = {
    metric: "mttr",
    service: "checkout-web",
    window: { since_ms: 0, until_ms: 7 * DAY },
    bucket_ms: 7 * DAY,
    points: [
      { start_ms: 0, end_ms: 7 * DAY, value: 1, unit: "seconds_median", sample: 1, gap: null },
    ],
  };
  test.each<[string, unknown]>([
    ["a null response", null],
    ["a bucket_ms that is not a number", { ...VALID_SERIES, bucket_ms: "1w" }],
    ["a null window", { ...VALID_SERIES, window: null }],
    ["a window with no until_ms", { ...VALID_SERIES, window: { since_ms: 0 } }],
    ["a null point", { ...VALID_SERIES, points: [null] }],
  ])("throws on %s", async (_label, response) => {
    const mock = createMockIpcClient([response]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await expect(runStats(["mttr", "--service", "checkout-web"])).rejects.toThrow(
      /Malformed metrics\.stats response/,
    );
    expect(out.stdout).toBe("");
  });

  test("the unbroken series those cases are built from DOES render (positive control)", async () => {
    const mock = createMockIpcClient([VALID_SERIES]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runStats(["mttr", "--service", "checkout-web"]);
    expect(out.stdout).toContain("1 of 1 buckets had data");
  });

  test("throws when the response has no window object", async () => {
    const mock = createMockIpcClient([
      { metric: "mttr", service: "checkout-web", bucket_ms: 7 * DAY, points: [] },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await expect(runStats(["mttr", "--service", "checkout-web"])).rejects.toThrow(
      /Malformed metrics\.stats response/,
    );
  });

  test("renders a table with a summary line for a normal (non-JSON) run", async () => {
    const mock = createMockIpcClient([
      {
        metric: "pr-merges",
        service: "checkout-web",
        window: { since_ms: 0, until_ms: 14 * DAY },
        bucket_ms: 7 * DAY,
        points: [
          { start_ms: 0, end_ms: 7 * DAY, value: 5, unit: "merges", sample: 5, gap: null },
          {
            start_ms: 7 * DAY,
            end_ms: 14 * DAY,
            value: null,
            unit: "merges",
            sample: 0,
            gap: "low_sample",
          },
        ],
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runStats(["pr-merges", "--service", "checkout-web"]);
    expect(out.stdout).toContain("pr-merges — checkout-web");
    expect(out.stdout).toContain("1 of 2 buckets had data · 1 empty (1 low_sample)");
    expect(out.stdout).toContain("—");
  });
});
