import { describe, expect, test } from "bun:test";
import { runRssIdleOnce } from "./bench-rss-idle.ts";
import { fakeSpawnEmitsMarker } from "./spawn-test-helpers.ts";

describe("runRssIdleOnce", () => {
  test("returns the sampler's RSS samples (bytes)", async () => {
    let pidCalls = 0;
    const samples = await runRssIdleOnce(
      { runs: 1, runner: "local-dev" },
      {
        spawn: fakeSpawnEmitsMarker({
          pid: 4242,
          stdoutChunks: ["[gateway] ready /tmp/sock\n"],
        }),
        durationMs: 100,
        intervalMs: 20,
        pidusage: async () => {
          pidCalls += 1;
          return { memory: 100_000_000 + pidCalls * 1_000 };
        },
      },
    );
    // How many readings fit in the window is up to the machine's timers, and the sampler's own
    // test counts them against a fake clock. Here every reading has to come back, in order.
    expect(pidCalls).toBeGreaterThanOrEqual(1);
    expect(samples).toEqual(
      Array.from({ length: pidCalls }, (_, i) => 100_000_000 + (i + 1) * 1_000),
    );
  });
});
