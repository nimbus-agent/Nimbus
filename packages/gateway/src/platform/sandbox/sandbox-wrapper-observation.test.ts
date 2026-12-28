/**
 * The real sandbox wrapper's network observation, end to end: a spawned wrapper (the
 * `sandbox-wrapper-observed.ts` fixture) and the window files it leaves. The writer's own unit
 * tests are in `network-observation-writer.test.ts`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SANDBOX_CWD_ENV,
  SANDBOX_OBSERVATION_FILE_ENV,
  SANDBOX_OBSERVATION_LABEL_ENV,
  SANDBOX_POLICY_ENV,
} from "./sandbox-policy.ts";

const LABEL = { extensionId: "com.example.weather", version: "1.2.3" };

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const tempRoot = (): string => {
  const r = mkdtempSync(join(tmpdir(), "nimbus-obs-wrapper-"));
  roots.push(r);
  return r;
};

/**
 * The wrapper's last window when the gateway stops it. A spawned wrapper, with a stand-in runner
 * that spawns its child unconfined, so this runs wherever SIGTERM runs a handler, sandbox or not.
 */
const WRAPPER_FIXTURE = resolve(
  import.meta.dir,
  "../../../test/fixtures/sandbox-wrapper-observed.ts",
);

/**
 * `Bun.spawn`, not `node:child_process`: a node spawn in a macOS test worker can lose its child's
 * exit and hang past `--timeout`.
 */
async function waitForExit(child: Bun.Subprocess, ms: number): Promise<number | null> {
  const timer = setTimeout(() => child.kill("SIGKILL"), ms);
  try {
    await child.exited;
    return child.signalCode === null ? child.exitCode : null;
  } finally {
    clearTimeout(timer);
  }
}

type WrapperMode =
  | "stay"
  | "exit"
  | "refuse"
  | "error"
  | "poll"
  | "poll-fail"
  | "poll-load-fail"
  | "poll-start-fail"
  | "exit-first"
  | "poll-exit-first";

function startWrapper(dir: string, mode: WrapperMode, observed = false, network: string[] = []) {
  const ready = join(dir, "ready");
  const argv = [process.execPath, WRAPPER_FIXTURE, ready, mode, ...(observed ? ["observed"] : [])];
  const wrapper = Bun.spawn(argv, {
    env: {
      ...process.env,
      [SANDBOX_POLICY_ENV]: JSON.stringify({
        id: "obs-test",
        permissions: { network, filesystem: { read: [], write: [] } },
      }),
      [SANDBOX_CWD_ENV]: join(dir, "cwd"),
      [SANDBOX_OBSERVATION_FILE_ENV]: join(dir, "ext_weather.1000.deadbeef"),
      [SANDBOX_OBSERVATION_LABEL_ENV]: JSON.stringify(LABEL),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  return { wrapper, ready };
}

/**
 * Waits for the child's ready file to hold its word. Existing is not enough: `writeFileSync` creates
 * the file empty before writing, and a signal sent in that gap kills the child mid-write.
 */
async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  const written = (): boolean => existsSync(path) && readFileSync(path, "utf8") !== "";
  while (!written() && Date.now() < deadline) await Bun.sleep(20);
  expect(written()).toBe(true);
}

/**
 * The run's two files: file 0, written at start, and the final one. The final file holds the
 * connection the stand-in reports from its own exit listener, registered inside `spawn` as the real
 * forwarder session's is, so it lands only if the wrapper's writer closes after it.
 */
function expectRunFiles(dir: string, observed = false): void {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort((a, b) => (a < b ? -1 : 1));
  expect(files).toEqual(["ext_weather.1000.deadbeef.0.json", "ext_weather.1000.deadbeef.1.json"]);
  const [first, last] = files.map(
    (f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>,
  );
  expect(first?.["runStart"]).toBe(true);
  expect(first?.["final"]).toBe(false);
  expect(first?.["entries"]).toEqual([]);
  expect(last?.["runStart"]).toBe(false);
  expect(last?.["final"]).toBe(true);
  expect(last?.["networkObserved"]).toBe(observed);
  expect(last?.["label"]).toEqual(LABEL);
  expect(last?.["entries"]).toEqual([{ o: "used", h: "api.github.com", p: 443, n: 1 }]);
}

describe("the wrapper's observation", () => {
  test("the child's own exit writes the final file, and its environment lacks the channel", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "exit");
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    await waitForFile(ready);
    expect(readFileSync(ready, "utf8")).toBe("absent");
    expectRunFiles(dir);
  }, 70_000);

  // Bun queues `exit` before `spawn` when the child has already exited inside `Bun.spawn`, which a
  // loaded macOS runner shows. The child ran, so the run is still counted with every file.
  test("a child whose exit arrives before its spawn event still leaves both files", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "exit-first");
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    await waitForFile(ready);
    expectRunFiles(dir);
  }, 70_000);

  // A stop's default action skips the `exit` listeners, so a handler must be in place before there
  // is a child to stop for.
  test("the stop signals have their handlers before the child is spawned", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "exit");
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    expect(readFileSync(`${ready}.signals`, "utf8")).toBe("SIGTERM,SIGINT,SIGHUP");
  }, 70_000);

  test("a runner that marks the spawn observed makes the file say so", async () => {
    const dir = tempRoot();
    const { wrapper } = startWrapper(dir, "exit", true);
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    expectRunFiles(dir, true);
  }, 70_000);
});

/** The run's window files, parsed, in seq order. */
function runFiles(dir: string): Record<string, unknown>[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort((a, b) => (a < b ? -1 : 1))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>);
}

/**
 * The Windows/macOS poller in the real wrapper, with a fake source and resolver (the fixture's
 * `poll` mode). The source reports nothing until the child has exited, so the final file holds its
 * connections only because the wrapper's exit handler stops the poller, whose last poll is
 * synchronous, BEFORE `process.exit` runs the writer's close.
 */
describe("the wrapper's connection poller", () => {
  test("its last poll reaches the final file; the run is observed from file 0; only declared names are resolved", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "poll", false, [
      "api.github.com:443",
      "uploads.github.com",
    ]);
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    const files = runFiles(dir);
    expect(files).toHaveLength(2);
    expect(files.map((f) => f["networkObserved"])).toEqual([true, true]);
    expect(files[0]?.["entries"]).toEqual([]);
    expect(files[1]?.["final"]).toBe(true);
    expect(files[1]?.["entries"]).toEqual([
      { o: "used", h: "api.github.com", p: 443, n: 1 },
      { o: "unmatched", h: "203.0.113.7", p: 443, n: 1 },
    ]);
    // I29 / I50 bound: the resolver saw the policy's declared names and nothing else.
    const resolved = readFileSync(`${ready}.resolved`, "utf8")
      .split("\n")
      .filter((l) => l !== "");
    expect([...new Set(resolved)].sort((a, b) => (a < b ? -1 : 1))).toEqual([
      "api.github.com",
      "uploads.github.com",
    ]);
  }, 70_000);

  // Started at exit, the poller's one poll runs before its declared names resolve (asynchronously),
  // so the declared host's address is kept verbatim as unmatched: recorded, never dropped.
  test("with the exit before the spawn event, the poller still starts, and its last poll lands", async () => {
    const dir = tempRoot();
    const { wrapper } = startWrapper(dir, "poll-exit-first", false, ["api.github.com:443"]);
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    const files = runFiles(dir);
    expect(files).toHaveLength(2);
    expect(files.map((f) => f["networkObserved"])).toEqual([true, true]);
    expect(files[0]?.["entries"]).toEqual([]);
    expect(files[1]?.["entries"]).toEqual([
      { o: "unmatched", h: "140.82.112.5", p: 443, n: 1 },
      { o: "unmatched", h: "203.0.113.7", p: 443, n: 1 },
    ]);
  }, 70_000);

  test("a source that fails to open leaves the run unobserved and the child unharmed", async () => {
    const dir = tempRoot();
    const { wrapper } = startWrapper(dir, "poll-fail", false, ["api.github.com:443"]);
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    const files = runFiles(dir);
    expect(files).toHaveLength(2);
    expect(files.map((f) => f["networkObserved"])).toEqual([false, false]);
    expect(files[1]?.["entries"]).toEqual([]);
  }, 70_000);

  test("an opener that fails to load says so once, observes nothing, and the child still runs", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "poll-load-fail", false, ["api.github.com:443"]);
    const stderr = new Response(wrapper.stderr).text();
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    await waitForFile(ready);
    const files = runFiles(dir);
    expect(files).toHaveLength(2);
    expect(files.map((f) => f["networkObserved"])).toEqual([false, false]);
    const lines = (await stderr)
      .split(/\r?\n/)
      .filter((l) => l.includes("not observing the network"));
    expect(lines).toEqual([
      "nimbus-sandbox-wrapper: not observing the network: the source module did not load",
    ]);
  }, 70_000);

  test("a poller that throws as it starts says so once, observes nothing, closes the source, and the child still runs", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "poll-start-fail", false, ["api.github.com:443"]);
    const stderr = new Response(wrapper.stderr).text();
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    await waitForFile(ready);
    const files = runFiles(dir);
    expect(files).toHaveLength(2);
    expect(files.map((f) => f["networkObserved"])).toEqual([false, false]);
    const lines = (await stderr)
      .split(/\r?\n/)
      .filter((l) => l.includes("not observing the network"));
    expect(lines).toEqual([
      "nimbus-sandbox-wrapper: not observing the network: the poller did not start",
    ]);
    expect(existsSync(`${ready}.closed`)).toBe(true);
  }, 70_000);

  test("a policy that declares no network starts no poller and resolves nothing", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "poll", false, []);
    expect(await waitForExit(wrapper, 30_000)).toBe(0);
    const files = runFiles(dir);
    expect(files.map((f) => f["networkObserved"])).toEqual([false, false]);
    expect(files[1]?.["entries"]).toEqual([]);
    expect(existsSync(`${ready}.resolved`)).toBe(false);
  }, 70_000);
});

describe("a spawn that fails counts no run", () => {
  for (const mode of ["refuse", "error"] as const) {
    test(`a ${mode === "refuse" ? "refused spawn" : "child that emits error"} writes no window file`, async () => {
      const dir = tempRoot();
      const { wrapper } = startWrapper(dir, mode);
      expect(await waitForExit(wrapper, 30_000)).toBe(2);
      expect(readdirSync(dir).filter((f) => f.endsWith(".json") || f.endsWith(".tmp"))).toEqual([]);
    }, 70_000);
  }
});

describe.skipIf(process.platform === "win32")("the wrapper's signal handlers", () => {
  test("SIGTERM to the wrapper still leaves a final file", async () => {
    const dir = tempRoot();
    const { wrapper, ready } = startWrapper(dir, "stay");
    await waitForFile(ready);
    wrapper.kill("SIGTERM");
    expect(await waitForExit(wrapper, 30_000)).toBe(143);
    expect(readFileSync(ready, "utf8")).toBe("absent");
    expectRunFiles(dir);
  }, 70_000);
});

/**
 * Why the case above skips on Windows, proved rather than assumed: `process.kill(pid, "SIGTERM")`
 * there terminates the process outright, and no handler runs, so no wrapper code can write on it.
 */
describe.skipIf(process.platform !== "win32")("SIGTERM on Windows", () => {
  test("runs no handler, so the signal case cannot run here", async () => {
    const dir = tempRoot();
    const marker = join(dir, "handled");
    const ready = join(dir, "ready");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        // A fixed script: the two paths arrive as argv, never inside the code.
        'const fs=require("fs");const [marker,ready]=process.argv.slice(-2);process.on("SIGTERM",()=>{fs.writeFileSync(marker,"x");process.exit(0)});fs.writeFileSync(ready,"");setInterval(()=>{},1000);',
        marker,
        ready,
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    const deadline = Date.now() + 30_000;
    while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(20);
    expect(existsSync(ready)).toBe(true);
    child.kill("SIGTERM");
    await waitForExit(child, 30_000);
    expect(existsSync(marker)).toBe(false);
  }, 70_000);
});
