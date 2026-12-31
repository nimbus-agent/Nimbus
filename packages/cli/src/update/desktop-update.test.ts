import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REQUEST_FILE, type UpdateRequest } from "./desktop-request.ts";
import {
  type DesktopUpdateDeps,
  latestDesktopVersion,
  runDesktopCheck,
  runDesktopUpdate,
} from "./desktop-update.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-desktop-update-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const manifest = (body: string, status = 200) => ({
  base: "https://example.test/nimbus",
  fetch: async (url: string) => {
    expect(url).toBe("https://example.test/nimbus/releases/latest/download/desktop-latest.json");
    return new Response(body, { status });
  },
});
const releaseOf = (version: unknown) => manifest(JSON.stringify({ version, platforms: {} }));

type Step = Record<string, unknown> | "silence";

/** A fake app: takes the request on the first poll, then writes one step per poll. */
function harness(steps: readonly Step[], over: Partial<DesktopUpdateDeps> = {}) {
  const lines: string[] = [];
  const drawn: string[] = [];
  const state = { clock: 1_800_000_000_000, started: 0, asked: 0, request: undefined as unknown };
  let at = 0;
  const deps: DesktopUpdateDeps = {
    platform: "linux",
    currentVersion: "12.30.0",
    source: releaseOf("12.31.0"),
    dir,
    plan: () => ({ command: "app", args: [], env: {} }),
    start: () => {
      state.started += 1;
      state.request = JSON.parse(readFileSync(join(dir, REQUEST_FILE), "utf8"));
      return { failure: () => undefined };
    },
    confirm: async () => {
      state.asked += 1;
      return true;
    },
    log: (l) => lines.push(l),
    status: (l) => drawn.push(l),
    interrupted: () => false,
    now: () => state.clock,
    sleep: async (ms) => {
      state.clock += ms;
      const step = steps[at++];
      if (step === undefined || step === "silence") return;
      const { id } = state.request as UpdateRequest;
      rmSync(join(dir, REQUEST_FILE), { force: true });
      writeFileSync(
        join(dir, `update-progress.${id}.json`),
        JSON.stringify({ id, at: state.clock, ...step }),
      );
    },
    ...over,
  };
  return { deps, lines, drawn, state };
}

describe("the versions", () => {
  test("only a stable release version is taken from the manifest", async () => {
    expect(await latestDesktopVersion(releaseOf("12.31.0"))).toBe("12.31.0");
    for (const bad of ["v12.31.0", "12.31", "012.31.0", "12.31.0-rc.1", 12, null, "\u001b[2J"]) {
      await expect(latestDesktopVersion(releaseOf(bad))).rejects.toThrow(
        "names no release version",
      );
    }
    await expect(latestDesktopVersion(manifest("null"))).rejects.toThrow();
  });

  test.each([
    ["12.31.0", 1],
    ["12.30.0", 0],
    ["12.29.0", 0],
  ] as const)("--check with %s as the newest exits %i and starts nothing", async (latest, code) => {
    const h = harness([], { source: releaseOf(latest) });
    expect(await runDesktopCheck(h.deps)).toBe(code);
    expect(h.lines).toEqual(["current: 12.30.0", `latest:  ${latest}`]);
    expect(h.state.started).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("an unreadable release is said, never taken for up to date", async () => {
    const source = manifest("gone", 404);
    const h = harness([], { source });
    expect(await runDesktopCheck(h.deps)).toBe(2);
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.lines[0]).toContain("Could not read the newest version");
    expect(h.state.asked).toBe(0);
  });

  test("up to date: the app is not touched", async () => {
    const h = harness([], { source: releaseOf("12.30.0") });
    expect(await runDesktopUpdate(h.deps)).toBe(0);
    expect(h.lines.at(-1)).toBe("Nimbus is up to date.");
    expect([h.state.asked, h.state.started]).toEqual([0, 0]);
  });
});

describe("the update", () => {
  const steps: Step[] = [
    { phase: "accepted" },
    { phase: "downloading", percent: 42 },
    { phase: "installing" },
    { phase: "installed" },
  ];

  test("macOS and Linux wait for the result", async () => {
    const h = harness(steps);
    expect(await runDesktopUpdate(h.deps)).toBe(0);
    expect((h.state.request as UpdateRequest).version).toBe("12.31.0");
    expect(h.drawn).toEqual(["Downloading… 42%", "Installing 12.31.0…"]);
    expect(h.lines.at(-1)).toContain("Updated to 12.31.0");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("Windows ends when the installer starts, and promises no more than that", async () => {
    const h = harness(steps, { platform: "win32" });
    expect(await runDesktopUpdate(h.deps)).toBe(0);
    expect(h.lines.at(-1)).toContain("Installing 12.31.0");
    // Not `nimbus --version`: a command that runs now would be in the installer's way.
    expect(h.lines.at(-1)).toContain("wait for that before you run");
    expect(h.lines.join("\n")).not.toContain("Updated to");
  });

  test("a No leaves no request and starts nothing", async () => {
    const h = harness([], { confirm: async () => false });
    expect(await runDesktopUpdate(h.deps)).toBe(0);
    expect(h.lines.at(-1)).toBe("Aborted.");
    expect(h.state.started).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("an install that cannot be updated from here is said before the question", async () => {
    const h = harness([], { plan: () => ({ refusal: "not from here" }) });
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toBe("not from here");
    expect(h.state.asked).toBe(0);
  });

  test("the app's reason for a failure is shown without control characters", async () => {
    const h = harness([{ phase: "failed", error: "disk \u001b[31mfull" }]);
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("The update failed: disk ");
    expect(h.lines.at(-1)).not.toContain("\u001b");
  });

  test("a second request while the first waits does not replace it", async () => {
    writeFileSync(join(dir, REQUEST_FILE), "{}");
    const h = harness([], { now: Date.now });
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("Another `nimbus update`");
    expect(h.state.started).toBe(0);
    expect(readFileSync(join(dir, REQUEST_FILE), "utf8")).toBe("{}");
  });
});

describe("the end of the wait", () => {
  test("an app that never answers: the request is taken back", async () => {
    const h = harness([]);
    const from = h.state.clock;
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.state.clock - from).toBeGreaterThanOrEqual(90_000);
    expect(h.lines.at(-1)).toContain("did not answer");
    expect(existsSync(join(dir, REQUEST_FILE))).toBe(false);
  });

  test("an app that cannot start is said at once", async () => {
    const h = harness([], { start: () => ({ failure: () => "it ended with code 1" }) });
    const from = h.state.clock;
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.state.clock).toBe(from);
    expect(h.lines.at(-1)).toContain("could not be started: it ended with code 1");
    expect(existsSync(join(dir, REQUEST_FILE))).toBe(false);
  });

  test("an app that goes quiet for a minute", async () => {
    const h = harness([{ phase: "downloading" }]);
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("does not finish");
  });

  test("a refusal in the same millisecond as the acceptance is not missed", async () => {
    const h = harness([
      { phase: "accepted", at: 5 },
      { phase: "failed", error: "an update is already running", at: 5 },
    ]);
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("an update is already running");
  });

  test("an install that hangs ends the wait after ten minutes, signs of life or not", async () => {
    const h = harness(Array.from({ length: 4000 }, (): Step => ({ phase: "installing" })));
    const from = h.state.clock;
    expect(await runDesktopUpdate(h.deps)).toBe(1);
    expect(h.state.clock - from).toBeGreaterThanOrEqual(600_000);
    expect(h.state.clock - from).toBeLessThan(610_000);
    expect(h.lines.at(-1)).toContain("does not finish");
  });

  test("signs of life keep a slow download going", async () => {
    const slow = Array.from(
      { length: 1000 },
      (_, i): Step => (i % 200 === 0 ? { phase: "downloading", percent: 1 } : "silence"),
    );
    const h = harness([...slow, { phase: "installed" }]);
    expect(await runDesktopUpdate(h.deps)).toBe(0);
  });

  test("Ctrl+C cancels a request nobody took, and only stops the waiting after that", async () => {
    let pressed = false;
    const early = harness([], { interrupted: () => true });
    expect(await runDesktopUpdate(early.deps)).toBe(130);
    expect(early.lines.at(-1)).toBe("Cancelled.");
    expect(readdirSync(dir)).toEqual([]);

    const late = harness([{ phase: "downloading", percent: 1 }], {
      interrupted: () => pressed,
      status: () => {
        pressed = true;
      },
    });
    expect(await runDesktopUpdate(late.deps)).toBe(130);
    expect(late.lines.at(-1)).toContain("goes on with the update");
  });
});
