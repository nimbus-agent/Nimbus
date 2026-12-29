/**
 * `nimbus stop` as a person runs it: the real CLI in a process of its own, against a real gateway and against a
 * stand-in that refuses. The gateway runs from source on a demo root (no OS credential store, no network), every
 * folder is inside a temporary root, and the CLI gets the same environment, so the gateway of the person who runs
 * the tests is never asked or signalled.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const fromHere = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const CLI = fromHere("../../src/index.ts");
const PATHS = fromHere("../../src/paths.ts");
const GATEWAY = fromHere("../../../gateway/src/index.ts");
const STAND_IN = fromHere("./fixtures/stop-gateway.ts");
const TEST_TIMEOUT_MS = 90_000;

/** Short names here and below: a Unix socket path must stay under 104 bytes on macOS. */
const ROOT = mkdtempSync(join(tmpdir(), "ns-"));
const running: ReturnType<typeof start>[] = [];

afterEach(async () => {
  for (const p of running.splice(0)) {
    p.proc.kill();
    await p.proc.exited;
  }
});
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function isolatedEnv(name: string): Record<string, string> {
  const dir = (part: string): string => {
    const path = join(ROOT, name, part);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(NIMBUS_|XDG_|CI$)/i.test(key)) env[key] = value;
  }
  return {
    ...env,
    APPDATA: dir("r"),
    LOCALAPPDATA: dir("l"),
    HOME: dir("h"),
    USERPROFILE: dir("h"),
    XDG_CONFIG_HOME: dir("c"),
    XDG_DATA_HOME: dir("d"),
    XDG_RUNTIME_DIR: dir("u"),
    TMPDIR: dir("t"),
    TEMP: dir("t"),
    TMP: dir("t"),
    NIMBUS_DEMO: "1",
    NIMBUS_NOTIFICATIONS: "off",
  };
}

function start(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const said = { text: "" };
  const read = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) said.text += decoder.decode(chunk, { stream: true });
  };
  const done = Promise.all([read(proc.stdout), read(proc.stderr)]);
  return { proc, said, done };
}

async function finished(args: string[], env: Record<string, string>) {
  const { proc, said, done } = start(args, env);
  const code = await proc.exited;
  await done;
  return { code, text: said.text };
}

/** Where the CLI looks for the state file, by its own answer; refused outside the temporary root. */
async function stateFile(env: Record<string, string>): Promise<string> {
  const script = `import { requireProfilePaths } from ${JSON.stringify(pathToFileURL(PATHS).href)};
process.stdout.write(requireProfilePaths().runtimeDir);`;
  const { text } = await finished(["-e", script], env);
  if (![ROOT, realpathSync(ROOT)].some((root) => text.startsWith(root + sep))) {
    throw new Error(`the CLI would leave the temporary root: ${text}`);
  }
  mkdirSync(text, { recursive: true });
  return join(text, "gateway.json");
}

async function launch(args: string[], env: Record<string, string>, ready: string) {
  const p = start(args, env);
  running.push(p);
  const until = performance.now() + 60_000;
  while (!p.said.text.includes(ready)) {
    if (p.proc.exitCode !== null || performance.now() > until) {
      throw new Error(`not ready: ${p.said.text}`);
    }
    await Bun.sleep(25);
  }
  return p;
}

const socketFor = (name: string): string =>
  process.platform === "win32"
    ? String.raw`\\.\pipe\nimbus-stop-e2e-${String(process.pid)}-${name}`
    : join(ROOT, name, "s");

describe("nimbus stop, with real processes", () => {
  test(
    "a gateway ends by itself: its own exit code 0 and its own line in the log",
    async () => {
      const env = isolatedEnv("a");
      const state = await stateFile(env);
      const gateway = await launch([GATEWAY], env, "[gateway] ready");
      const recorded = JSON.parse(readFileSync(state, "utf8")) as { pid: number };
      expect(recorded.pid).toBe(gateway.proc.pid);
      const stop = await finished([CLI, "stop"], env);
      expect(stop).toEqual({ code: 0, text: expect.stringContaining("Gateway stopped") });
      // A process ended by a signal has neither: on Windows its exit code is 1.
      expect(await gateway.proc.exited).toBe(0);
      await gateway.done;
      expect(gateway.said.text).toContain("stop requested");
      expect(existsSync(state)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a running change refuses the stop with exit code 3; --force ends it",
    async () => {
      const env = isolatedEnv("b");
      const state = await stateFile(env);
      const gateway = await launch([STAND_IN, state, socketFor("b"), "busy"], env, "ready");
      const refused = await finished([CLI, "stop"], env);
      expect(refused.code).toBe(3);
      expect(refused.text).toMatch(
        /An approved change is running: Terraform apply, started [0-9]{2}:[0-9]{2}[.]/,
      );
      expect(refused.text).not.toContain("Gateway stopped");
      expect(gateway.proc.exitCode).toBeNull();
      expect(existsSync(state)).toBe(true);

      const forced = await finished([CLI, "stop", "--force"], env);
      expect(forced.code).toBe(0);
      expect(forced.text).toContain("Gateway stopped");
      expect(forced.text).toContain("may have been cut off");
      expect(await gateway.proc.exited).toBe(0);
      expect(existsSync(state)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a gateway from before this method is ended by the signal, as it was",
    async () => {
      const env = isolatedEnv("c");
      const state = await stateFile(env);
      const gateway = await launch([STAND_IN, state, socketFor("c"), "older"], env, "ready");
      const stop = await finished([CLI, "stop"], env);
      expect(stop).toEqual({ code: 0, text: expect.stringContaining("Gateway stopped") });
      expect(await gateway.proc.exited).not.toBe(0);
      expect(existsSync(state)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});
