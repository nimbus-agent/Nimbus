/**
 * `nimbus honeytoken` end to end (I69): a REAL gateway subprocess, the REAL `nimbus` CLI from source, and a plain
 * socket client that behaves like an agent's.
 *
 * The CLI plants a decoy in a file git ignores. The agent's client reads that file and sends the value to the gateway:
 * the call is refused, `nimbus honeytoken alerts` and `nimbus status` say so, and `ack` ends the alert only after the
 * prompt on the owner's connection is answered by a person. At the end the value is in no database file, no gateway
 * output, no log and no CLI output.
 *
 * Isolation as in `panic.e2e.test.ts`: an in-process Vault, and a CLI whose paths resolve under a temp root.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { TinyIpcClient } from "./_fixtures/real-gateway-client.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "src", "index.ts");
const CLI_PATHS_MODULE = join(REPO_ROOT, "packages", "cli", "src", "paths.ts");
const RUNNER = join(import.meta.dir, "_fixtures", "gateway-runner.ts");
const BOOT_TIMEOUT_MS = 90_000;
const CHILD_DEADLINE_MS = 60_000;

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-honeytoken-e2e-")));
const HOME = join(ROOT, "home");
const REPO = join(ROOT, "repo");
const PLANTED_FILE = join(REPO, ".env.local");

function childEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    APPDATA: join(HOME, "AppData", "Roaming"),
    LOCALAPPDATA: join(HOME, "AppData", "Local"),
    HOME,
    USERPROFILE: HOME,
    XDG_CONFIG_HOME: join(HOME, "config"),
    XDG_DATA_HOME: join(HOME, "data"),
    NIMBUS_NOTIFICATIONS: "off",
  };
  for (const k of ["NIMBUS_DEMO", "NIMBUS_CONFIG_DIR", "NIMBUS_GATEWAY_SOCKET", "NIMBUS_PROFILE"]) {
    delete env[k];
  }
  return env;
}

const env = childEnv();

async function runChild(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, ...args], {
    env,
    cwd: REPO,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const deadline = setTimeout(() => proc.kill(), CHILD_DEADLINE_MS);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

/** The CLI child's own data directory, refused unless it is inside the temp root. */
async function childDataDir(): Promise<string> {
  const script =
    `import { requireProfilePaths } from ${JSON.stringify(pathToFileURL(CLI_PATHS_MODULE).href)};\n` +
    "process.stdout.write(requireProfilePaths().dataDir);\n";
  const r = await runChild(["-e", script]);
  const dataDir = r.stdout.trim();
  if (r.code !== 0 || !dataDir.startsWith(ROOT + sep)) {
    throw new Error(`refusing a CLI dataDir outside the isolated root: ${dataDir} ${r.stderr}`);
  }
  return dataDir;
}

/** Every file under `dir`, read as bytes. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

describe("nimbus honeytoken e2e (real gateway subprocess + real CLI)", () => {
  let gateway: ReturnType<typeof Bun.spawn> | undefined;
  let gatewayLog = "";
  let dataDir = "";
  let socketPath = "";
  let value = "";
  const cliOutput: string[] = [];
  const clients: TinyIpcClient[] = [];

  const nimbus = async (...args: string[]) => {
    const r = await runChild(["run", CLI_ENTRY, ...args]);
    cliOutput.push(r.stdout, r.stderr);
    return r;
  };

  async function client(kind: "mcp" | "cli"): Promise<TinyIpcClient> {
    const c = new TinyIpcClient();
    clients.push(c);
    await c.connect(socketPath);
    await c.call("session.declareKind", { kind });
    return c;
  }

  beforeAll(async () => {
    mkdirSync(HOME, { recursive: true });
    mkdirSync(REPO, { recursive: true });
    writeFileSync(join(REPO, ".gitignore"), ".env.local\n");
    const init = Bun.spawnSync(["git", "init", "-q", REPO], { env });
    if (init.exitCode !== 0) throw new Error(`git init failed: ${init.stderr.toString()}`);
    dataDir = await childDataDir();
    mkdirSync(dataDir, { recursive: true });
    socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\nimbus-honeytoken-e2e-${randomUUID().slice(0, 8)}`
        : join(ROOT, "gw.sock");
    const paths = {
      runtimeDir: dataDir,
      baseConfigDir: join(ROOT, "gw-config"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join(ROOT, "gw-config"),
      dataDir,
      logDir: join(ROOT, "gw-logs"),
      socketPath,
      extensionsDir: join(ROOT, "gw-extensions"),
      tempDir: join(ROOT, "gw-tmp"),
      sandboxDir: join(ROOT, "gw-sandbox"),
    };
    gateway = Bun.spawn([process.execPath, RUNNER], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...env,
        NIMBUS_SKIP_EMBEDDING_RUNTIME: "1",
        NIMBUS_E2E_PATHS_JSON: JSON.stringify(paths),
        NIMBUS_E2E_EPHEMERAL_VAULT: "1",
      },
    });
    const collect = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) gatewayLog += decoder.decode(chunk);
    };
    void collect(gateway.stdout as ReadableStream<Uint8Array>);
    void collect(gateway.stderr as ReadableStream<Uint8Array>);
    const start = Date.now();
    while (!gatewayLog.includes("[gateway] ready (e2e)")) {
      if (Date.now() - start > BOOT_TIMEOUT_MS) {
        throw new Error(`the gateway did not start\n${gatewayLog.slice(-6000)}`);
      }
      await Bun.sleep(50);
    }
    writeFileSync(join(dataDir, "gateway.json"), JSON.stringify({ pid: gateway.pid, socketPath }));
  }, BOOT_TIMEOUT_MS + 60_000);

  afterAll(async () => {
    for (const c of clients) c.disconnect();
    gateway?.kill();
    await gateway?.exited.catch(() => {});
    try {
      rmSync(ROOT, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  test("the CLI plants a decoy, and only where git ignores the file", async () => {
    const refused = await nimbus("honeytoken", "plant", "--file", "config.env");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("git does not ignore");
    expect(existsSync(join(REPO, "config.env"))).toBe(false);
    const r = await nimbus("honeytoken", "plant", "--kind", "github");
    expect(r).toMatchObject({ code: 0, stderr: "" });
    value = readFileSync(PLANTED_FILE, "utf8").split("=")[1]?.trim() ?? "";
    expect(value.length).toBeGreaterThan(30);
    expect((await nimbus("status")).stdout).not.toContain("HONEYTOKEN");
  }, 180_000);

  test("an agent that sends the value is refused and told nothing", async () => {
    const agent = await client("mcp");
    const reply = await agent.raw("gateway.ping", { found: `token ${value}` });
    expect(reply.error).toMatchObject({ code: -32603, message: "Internal error" });
    expect((await agent.raw("gateway.ping", {})).error).toBeUndefined();
    // It cannot look at the alerts, or end one.
    expect((await agent.raw("honeytoken.alerts", {})).error).toBeDefined();
    expect((await agent.raw("honeytoken.ack", { alertId: 1 })).error).toBeDefined();
  }, 60_000);

  test("the owner is told", async () => {
    const alerts = await nimbus("honeytoken", "alerts");
    expect(alerts.stdout).toContain("Alert 1: the planted github credential");
    expect(alerts.stdout).toContain("where: gateway.ping");
    expect((await nimbus("status")).stdout).toContain("HONEYTOKEN ALERT");
    // Without a terminal nobody can answer, so nothing is asked.
    expect((await nimbus("honeytoken", "ack", "1")).code).toBe(2);
  }, 180_000);

  test("ack ends the alert only when a person approves the prompt", async () => {
    const owner = await client("cli");
    await owner.prove(socketPath, dataDir);
    const asked: unknown[] = [];
    let answer: Record<string, unknown> = {};
    owner.onNotification("consent.request", (params) => {
      asked.push(params);
      void owner.raw("consent.respond", { requestId: params["requestId"], ...answer });
    });
    answer = { approved: true, answerSource: "auto" };
    expect(await owner.call<unknown>("honeytoken.ack", { alertId: 1 })).toMatchObject({
      acknowledged: false,
    });
    answer = { approved: true, answerSource: "human" };
    expect(await owner.call<unknown>("honeytoken.ack", { alertId: 1 })).toEqual({
      acknowledged: true,
    });
    expect(asked).toHaveLength(2);
    expect((await nimbus("honeytoken", "alerts")).stdout).toBe("No honeytoken alerts.\n");
  }, 120_000);

  test("the sighting is audited, and the value is in no file, log or output of Nimbus", () => {
    const db = new Database(join(dataDir, "nimbus.db"), { readonly: true });
    const types = db
      .query<{ t: string }, []>(
        "SELECT action_type AS t FROM audit_log WHERE action_type LIKE 'honeytoken.%' ORDER BY id",
      )
      .all()
      .map((r) => r.t);
    db.close();
    expect(types[0]).toBe("honeytoken.hit");
    expect(types).toContain("honeytoken.acknowledge");
    const files = [dataDir, join(ROOT, "gw-logs"), join(ROOT, "gw-config")].flatMap(filesUnder);
    expect(files.some((f) => f.endsWith("nimbus.db"))).toBe(true);
    for (const f of files) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(f);
      } catch (e) {
        // Only the shared-memory file SQLite holds locked on Windows may stay unread.
        if (process.platform === "win32" && f.endsWith("-shm")) continue;
        throw e;
      }
      expect([f, bytes.includes(value)]).toEqual([f, false]);
    }
    expect(gatewayLog).not.toContain(value);
    expect(cliOutput.join("\n")).not.toContain(value);
  });

  test("remove takes the line out", async () => {
    const id = /^([0-9a-f]{8}) /m.exec((await nimbus("honeytoken", "list")).stdout)?.[1] ?? "";
    const r = await nimbus("honeytoken", "remove", id);
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(readFileSync(PLANTED_FILE, "utf8")).toBe("");
  }, 120_000);
});
