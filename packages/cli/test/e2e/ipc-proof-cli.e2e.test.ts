/**
 * The proven local channel through the REAL `nimbus` CLI, as a person sees it (design
 * `2026-12-02-ipc-secret-channel-design.md` §5.4): a spawned `nimbus clip pair` against a fake
 * gateway on a real socket. CLI unit tests mock the client away, so this is where the message on
 * stderr and the exit code 1 are asserted (`clip pair`: its RESULT is a secret, the one-time pairing code,
 * and unlike `vault get` it asks nothing first) — and that the secret method never reaches a gateway
 * that did not prove itself.
 *
 * Every path the child derives is resolved BY a child under the same env and refused unless it is
 * inside the isolated root (the `dumb-terminal.test.ts` pattern), so a real profile is never
 * written.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";

import {
  type FakeProofGateway,
  startFakeProofGateway,
} from "../../src/lib/ipc-proof/fake-proof-gateway.test-support.ts";
import { newNonce, proofKeyFileName, toHex } from "../../src/lib/ipc-proof/proof-crypto.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "src", "index.ts");
const PATHS_MODULE = join(REPO_ROOT, "packages", "cli", "src", "paths.ts");
const BUN_EXECUTABLE = process.execPath;
const SPAWN_DEADLINE_MS = 30_000;
const TEST_TIMEOUT_MS = 60_000;

const ROOT = mkdtempSync(join(tmpdir(), "nimbus-ipc-proof-cli-"));
const fakes: FakeProofGateway[] = [];

afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
});
afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function childEnv(
  home: string,
  extra: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
  };
  delete env["NIMBUS_DEMO"];
  delete env["NIMBUS_CONFIG_DIR"];
  delete env["NIMBUS_GATEWAY_SOCKET"];
  delete env["CI"];
  Object.assign(env, extra);
  return env;
}

async function runChild(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BUN_EXECUTABLE, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const deadline = setTimeout(() => proc.kill(), SPAWN_DEADLINE_MS);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

/** The child's own `getCliPlatformPaths().dataDir`, refused unless it is inside `home`. */
async function childDataDir(
  home: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  const script =
    `import { getCliPlatformPaths } from ${JSON.stringify(pathToFileURL(PATHS_MODULE).href)};\n` +
    "process.stdout.write(getCliPlatformPaths().dataDir);\n";
  const r = await runChild(["-e", script], env);
  if (r.code !== 0) throw new Error(`resolving the child's dataDir failed: ${r.stderr}`);
  const dataDir = r.stdout.trim();
  const inside = [home, realpathSync(home)].some((root) => dataDir.startsWith(root + sep));
  if (!inside) throw new Error(`refusing to seed outside the isolated root: ${dataDir}`);
  return dataDir;
}

/** A fake gateway, and a profile whose `gateway.json` points at it; `clientKey` seeds the CLI's key file. */
async function profile(
  name: string,
  clientKey: Uint8Array | undefined,
  extraEnv: Record<string, string> = {},
): Promise<{ fake: FakeProofGateway; env: Record<string, string | undefined> }> {
  const serverKey = newNonce();
  const fake = await startFakeProofGateway({ serverKey });
  fakes.push(fake);
  const home = join(ROOT, name);
  mkdirSync(home, { recursive: true });
  const env = childEnv(home, extraEnv);
  const dataDir = await childDataDir(home, env);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, "gateway.json"),
    JSON.stringify({ pid: process.pid, socketPath: fake.socketPath }),
  );
  if (clientKey !== undefined) {
    const k = clientKey === PROVEN ? serverKey : clientKey;
    writeFileSync(join(dataDir, proofKeyFileName(fake.socketPath, process.platform)), toHex(k));
  }
  return { fake, env };
}

/** Sentinel: seed the CLI with the fake gateway's own key. */
const PROVEN = new Uint8Array(0);

describe("nimbus clip pair through the proven channel (real CLI process)", () => {
  test(
    "no key file (a gateway from an older Nimbus): exit 1, the restart hint, nothing sent (Review Focus 1)",
    async () => {
      const { fake, env } = await profile("missing", undefined);
      const r = await runChild(["run", CLI_ENTRY, "clip", "pair"], env);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("missing or unreadable");
      expect(r.stderr).toContain("nimbus stop && nimbus start");
      expect(fake.methods()).not.toContain("clip.pair");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an impostor on the socket: exit 1, the impostor message, nothing sent",
    async () => {
      const { fake, env } = await profile("impostor", newNonce());
      const r = await runChild(["run", CLI_ENTRY, "clip", "pair"], env);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        `Something other than your Nimbus gateway is answering on ${fake.socketPath}`,
      );
      expect(fake.methods()).toEqual(["session.declareKind", "session.prove"]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the real gateway's key: proves, then sends, exit 0",
    async () => {
      const { fake, env } = await profile("proven", PROVEN);
      const r = await runChild(["run", CLI_ENTRY, "clip", "pair"], env);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(fake.methods()).toEqual([
        "session.declareKind",
        "session.prove",
        "session.proveClient",
        "clip.pair",
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "demo mode: the demo CLI reads the demo gateway's key from the demo data dir (Review Focus 5)",
    async () => {
      const { fake, env } = await profile("demo", PROVEN, { NIMBUS_DEMO: "1" });
      const r = await runChild(["run", CLI_ENTRY, "clip", "pair"], env);
      expect(r.code).toBe(0);
      expect(fake.methods()).toEqual([
        "session.declareKind",
        "session.prove",
        "session.proveClient",
        "clip.pair",
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("every CLI connection declares cli first (ruling P1, I67)", () => {
  test(
    "a plain `nimbus search` reaches the gateway as cli: its first frame is session.declareKind { kind: cli }",
    async () => {
      const { fake, env } = await profile("search", PROVEN);
      await runChild(["run", CLI_ENTRY, "search", "refund"], env);
      const frames = fake
        .received()
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { method: string; params?: unknown });
      expect(frames[0]).toMatchObject({ method: "session.declareKind", params: { kind: "cli" } });
      expect(frames.map((f) => f.method)).toContain("index.searchRanked");
      expect(frames.filter((f) => f.method === "session.declareKind")).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );
});
