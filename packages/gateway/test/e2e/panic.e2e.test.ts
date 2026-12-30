/**
 * `nimbus panic` end to end (spec § Acceptance, the two E2E rows): a REAL gateway subprocess
 * (`gateway-runner.ts`) driven by the REAL `nimbus` CLI from source.
 *
 * Seeded: the HTTP write token, a clipper token, the SCIM bearer, a connector credential (for the
 * rotation list) and a colleague who paired over the LAN and holds a namespace grant. Then:
 *   - `nimbus panic --plan --json` reports the same per-step counts and peer list as the run;
 *   - `nimbus panic --yes --json` exits 0, after which the HTTP write surface (`POST /v1/deployments`
 *     and `PUT /v1/admin/policy`) answers 503 `write_surface_disabled`, the clipper token and the SCIM
 *     bearer are refused, the colleague's grant is revoked, and the LAN listener takes no connection,
 *     so their federated query gets no answer;
 *   - the audit log holds `panic.run` and one `panic.<step>` row per step, all with the run's id;
 *   - no seeded secret appears in the CLI's output, the gateway's output or the audit rows.
 *
 * Isolation. The gateway runs on an in-process EphemeralVault (`NIMBUS_E2E_EPHEMERAL_VAULT`): panic
 * DELETES and ROTATES Vault keys, and the macOS Keychain and Linux libsecret stores are shared by
 * every gateway on the machine. The CLI child resolves its paths under a temp HOME/APPDATA/XDG root
 * (refused unless inside it, the `ipc-proof-cli.e2e.test.ts` pattern); the gateway's data dir IS
 * that resolved dir, so the CLI finds it through `gateway.json` and its I62 key file.
 *
 * The colleague is a key pair of this test: it pairs with the code `nimbus lan open` prints and asks
 * over the LAN, as another gateway would (no second gateway process runs). The cut of a session that
 * is open during the panic is covered in process by `src/ipc/lan-server.revoke.test.ts`.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sendFederatedOverWire } from "../../src/ipc/lan-client.ts";
import { generateBoxKeypair } from "../../src/ipc/lan-crypto.ts";
import { outboundPairHandshake } from "../../src/ipc/lan-pair-client.ts";
import { PANIC_STEP_ORDER, type PanicStepName } from "../../src/panic/panic-types.ts";
import { TinyIpcClient } from "./_fixtures/real-gateway-client.ts";
import { pickSentinelPort } from "./_fixtures/sentinel-port.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "src", "index.ts");
const CLI_PATHS_MODULE = join(REPO_ROOT, "packages", "cli", "src", "paths.ts");
const RUNNER = join(import.meta.dir, "_fixtures", "gateway-runner.ts");
const BOOT_TIMEOUT_MS = 90_000;
const CHILD_DEADLINE_MS = 60_000;

const ISSUER = "https://idp.panic-e2e.example";
const COLLEAGUE = generateBoxKeypair();
const PEER_ID = `peer:${bytesToHex(COLLEAGUE.publicKey.subarray(0, 8))}`;
const NAMESPACE = "panic-e2e-ns";
const CI_SERVICE = "payments";

/** A deployment annotation `POST /v1/deployments` accepts (a configured service, a recent start). */
function deploymentBody(): string {
  return JSON.stringify({
    service: CI_SERVICE,
    provider: "github-actions",
    environment: "prod",
    sha: "abc1234",
    ref: "main",
    status: "success",
    started_at_ms: Date.now() - 60_000,
  });
}

const SECRETS = {
  write: `deploy-${randomUUID()}`,
  clip: `clip-${randomUUID()}`,
  scim: `scim-${randomUUID()}`,
  github: `ghp_${randomUUID().replaceAll("-", "")}`,
} as const;

type StepName = PanicStepName;
type Peer = { peerId: string; name: string; fingerprint: string };
type Plan = { counts: Record<StepName, number>; peers: Peer[] };
type Run = Plan & {
  runId: string;
  anyFailed: boolean;
  summaryAudited: boolean;
  steps: { step: StepName; outcome: string; count: number }[];
};

const ROOT = mkdtempSync(join(tmpdir(), "nimbus-panic-e2e-"));
const HOME = join(ROOT, "home");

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

async function runChild(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const deadline = setTimeout(() => proc.kill(), CHILD_DEADLINE_MS);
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

/** The CLI child's own `requireProfilePaths().dataDir`, refused unless it is inside the temp root. */
async function childDataDir(env: Record<string, string | undefined>): Promise<string> {
  const script =
    `import { requireProfilePaths } from ${JSON.stringify(pathToFileURL(CLI_PATHS_MODULE).href)};\n` +
    "process.stdout.write(requireProfilePaths().dataDir);\n";
  const r = await runChild(["-e", script], env);
  if (r.code !== 0) throw new Error(`resolving the CLI dataDir failed: ${r.stderr}`);
  const dataDir = r.stdout.trim();
  const inside = [ROOT, realpathSync(ROOT)].some((root) => dataDir.startsWith(root + sep));
  if (!inside) throw new Error(`refusing a CLI dataDir outside the isolated root: ${dataDir}`);
  return dataDir;
}

async function until(probe: () => boolean, what: string, ms: number): Promise<void> {
  const start = Date.now();
  while (!probe()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** True when a TCP connection to 127.0.0.1:`port` is accepted. */
function tcpAccepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: "127.0.0.1", port });
    const done = (ok: boolean): void => {
      s.destroy();
      resolve(ok);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
    s.setTimeout(5_000, () => done(false));
  });
}

describe("nimbus panic e2e (real gateway subprocess + real CLI)", () => {
  const env = childEnv();
  let gateway: ReturnType<typeof Bun.spawn> | undefined;
  let gatewayLog = "";
  let dataDir = "";
  let httpPort = 0;
  let lanPort = 0;
  let gatewayKey: Uint8Array = new Uint8Array();
  const ipc = new TinyIpcClient();
  let plan: Plan | undefined;
  let run: Run | undefined;
  const cliOutput: string[] = [];

  const http = (method: string, path: string, token: string, body: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${String(httpPort)}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
    });

  /** What the colleague gets from their own computer: a reply, or the reason why there is none. */
  const colleagueAsks = async (): Promise<{ kind?: string; unreachable?: string }> => {
    try {
      const reply = await sendFederatedOverWire({
        host: "127.0.0.1",
        port: lanPort,
        selfKp: COLLEAGUE,
        peerPubkey: gatewayKey,
        method: "federation.query",
        params: { namespace: NAMESPACE, purpose: "panic e2e" },
        answerTimeoutMs: 10_000,
        link: { known: 2 },
      });
      return reply as { kind?: string };
    } catch (e) {
      return { unreachable: String(e) };
    }
  };

  function read<T>(sql: string): T[] {
    const db = new Database(join(dataDir, "nimbus.db"), { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return db.query(sql).all() as T[];
    } finally {
      db.close();
    }
  }

  const activeGrants = () =>
    read<{ peer_id: string }>("SELECT peer_id FROM federation_grants WHERE revoked_at IS NULL").map(
      (r) => r.peer_id,
    );

  const panicAuditRows = () =>
    read<{ action_type: string; action_json: string; hitl_status: string }>(
      "SELECT action_type, action_json, hitl_status FROM audit_log WHERE action_type LIKE 'panic.%' ORDER BY id ASC",
    ).map((r) => ({
      actionType: r.action_type,
      actionJson: r.action_json,
      hitlStatus: r.hitl_status,
    }));

  beforeAll(async () => {
    mkdirSync(HOME, { recursive: true });
    dataDir = await childDataDir(env);
    mkdirSync(dataDir, { recursive: true });
    httpPort = await pickSentinelPort();
    do lanPort = await pickSentinelPort();
    while (lanPort === httpPort);

    const paths = {
      runtimeDir: dataDir,
      baseConfigDir: join(ROOT, "gw-config"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join(ROOT, "gw-config"),
      dataDir,
      logDir: join(ROOT, "gw-logs"),
      socketPath:
        process.platform === "win32"
          ? `\\\\.\\pipe\\nimbus-panic-e2e-${String(process.pid)}-${randomUUID().slice(0, 8)}`
          : join(ROOT, "gw.sock"),
      extensionsDir: join(ROOT, "gw-extensions"),
      tempDir: join(ROOT, "gw-tmp"),
      sandboxDir: join(ROOT, "gw-sandbox"),
    };
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      join(paths.configDir, "nimbus.toml"),
      [
        "[federation]",
        "enabled = true",
        "mdns_enabled = false",
        "",
        "[lan]",
        "enabled = true",
        'bind = "127.0.0.1"',
        `port = ${String(lanPort)}`,
        "",
        "[identity]",
        "enabled = true",
        `issuer = "${ISSUER}"`,
        'client_id = "panic-e2e"',
        "",
        "[scim]",
        "enabled = true",
        "",
        `[ci.service.${CI_SERVICE}]`,
        'repos = ["github:acme/payments"]',
      ].join("\n"),
    );

    gateway = Bun.spawn([process.execPath, RUNNER], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...env,
        NIMBUS_SKIP_EMBEDDING_RUNTIME: "1",
        NIMBUS_E2E_PATHS_JSON: JSON.stringify(paths),
        NIMBUS_E2E_EPHEMERAL_VAULT: "1",
        NIMBUS_HTTP_PORT: String(httpPort),
        NIMBUS_E2E_SEED_VAULT_JSON: JSON.stringify({
          "http_api.deployment_token": SECRETS.write,
          "http_api.web_clipper_tokens": JSON.stringify({ browser: SECRETS.clip }),
          "identity.scim.bearer": SECRETS.scim,
          "github.pat": SECRETS.github,
        }),
        // Seeds the operator session the I18 guard needs before a federated query is answered.
        NIMBUS_E2E_SEED_SCIM_JSON: JSON.stringify([
          { externalId: "ext-owner", userName: "owner", email: "owner@acme.com", active: true },
        ]),
      },
    });
    const collect = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) gatewayLog += decoder.decode(chunk);
    };
    void collect(gateway.stdout as ReadableStream<Uint8Array>);
    void collect(gateway.stderr as ReadableStream<Uint8Array>);
    try {
      await until(
        () => gatewayLog.includes("[gateway] ready (e2e)"),
        "gateway ready",
        BOOT_TIMEOUT_MS,
      );
    } catch (e) {
      throw new Error(
        `${e instanceof Error ? e.message : String(e)}\n--- gateway output ---\n${gatewayLog.slice(-6000)}`,
      );
    }
    // What `nimbus start` leaves behind: the CLI finds the gateway through this file.
    writeFileSync(
      join(dataDir, "gateway.json"),
      JSON.stringify({ pid: gateway.pid, socketPath: paths.socketPath }),
    );

    const opened = await runChild(["run", CLI_ENTRY, "lan", "open"], env);
    const code = /^Pairing code: (\S+)$/m.exec(opened.stdout)?.[1];
    if (code === undefined) throw new Error(`nimbus lan open gave no code: ${opened.stderr}`);
    gatewayKey = await outboundPairHandshake("127.0.0.1", lanPort, code, COLLEAGUE);

    await ipc.connect(paths.socketPath);
    await ipc.call("session.declareKind", { kind: "cli" });
    await ipc.call("federation.namespace.publish", {
      name: NAMESPACE,
      filters: [{ kind: "service", value: "github" }],
    });
    await ipc.call("federation.namespace.grant", {
      namespace: NAMESPACE,
      peerId: PEER_ID,
      role: "viewer",
      standingConsent: true,
    });
  }, BOOT_TIMEOUT_MS + 30_000);

  afterAll(async () => {
    ipc.disconnect();
    gateway?.kill();
    await gateway?.exited.catch(() => {});
    try {
      rmSync(ROOT, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  test("before panic: every seeded door is open", async () => {
    expect((await colleagueAsks()).kind).toBe("ok");
    expect(await tcpAccepts(lanPort)).toBe(true);
    expect(activeGrants()).toEqual([PEER_ID]);
    // The deployment route accepts a real annotation: the positive control for its 503 after panic.
    const deploy = await http("POST", "/v1/deployments", SECRETS.write, deploymentBody());
    expect(deploy.status).toBe(200);
    // A valid bearer gets past auth on each other surface (the body is deliberately not valid).
    const policy = await http("PUT", "/v1/admin/policy", SECRETS.write, "{}");
    expect([401, 503]).not.toContain(policy.status);
    const clip = await http("POST", "/v1/clips", SECRETS.clip, "{}");
    expect([401, 503]).not.toContain(clip.status);
    const scim = await http("POST", "/scim/v2/Users", SECRETS.scim, "{}");
    expect([401, 503]).not.toContain(scim.status);
  }, 60_000);

  test("--plan --json is the card: counts and peers, changing nothing", async () => {
    const r = await runChild(["run", CLI_ENTRY, "panic", "--plan", "--json"], env);
    cliOutput.push(r.stdout, r.stderr);
    expect(r.code).toBe(0);
    plan = JSON.parse(r.stdout) as Plan;
    // write token + one clipper token + the SCIM bearer
    expect(plan.counts.http_bearers).toBe(3);
    expect(plan.counts.federation_grants).toBe(1);
    expect(plan.counts.lan_stop).toBe(1);
    expect(plan.peers.map((p) => p.peerId)).toContain(PEER_ID);
    // The plan changed nothing: the doors are still open and nothing was audited.
    expect((await colleagueAsks()).kind).toBe("ok");
    expect(panicAuditRows()).toHaveLength(0);
  }, 90_000);

  test("--yes --json runs every step; the result equals the plan", async () => {
    const r = await runChild(["run", CLI_ENTRY, "panic", "--yes", "--json"], env);
    cliOutput.push(r.stdout, r.stderr);
    expect(r.code).toBe(0);
    run = JSON.parse(r.stdout) as Run;
    expect(run.anyFailed).toBe(false);
    expect(run.summaryAudited).toBe(true);
    expect(run.steps.map((s) => s.step)).toEqual([...PANIC_STEP_ORDER]);
    expect(run.steps.every((s) => s.outcome !== "failed")).toBe(true);
    expect(plan).toBeDefined();
    expect(run.counts).toEqual(plan?.counts as Record<StepName, number>);
    expect(run.peers).toEqual(plan?.peers as Peer[]);
  }, 90_000);

  test("after panic: HTTP write 503, clipper and SCIM refused, LAN down, colleague's grant gone", async () => {
    expect(run).toBeDefined();
    // Both static-bearer routes read `http_api.deployment_token` per request; panic deleted it.
    const deploy = await http("POST", "/v1/deployments", SECRETS.write, deploymentBody());
    expect(deploy.status).toBe(503);
    expect(((await deploy.json()) as { error?: string }).error).toBe("write_surface_disabled");
    const policy = await http("PUT", "/v1/admin/policy", SECRETS.write, "{}");
    expect(policy.status).toBe(503);
    expect(((await policy.json()) as { error?: string }).error).toBe("write_surface_disabled");
    expect((await http("POST", "/v1/clips", SECRETS.clip, "{}")).status).toBe(401);
    expect((await http("POST", "/scim/v2/Users", SECRETS.scim, "{}")).status).toBe(503);
    expect(await tcpAccepts(lanPort)).toBe(false);
    expect(await colleagueAsks()).toEqual({ unreachable: expect.any(String) });
    // And they would get nothing after a restart either.
    expect(activeGrants()).toEqual([]);
  }, 60_000);

  test("audit: panic.run and one row per step, one run id, approval never claimed", () => {
    expect(run).toBeDefined();
    const rows = panicAuditRows();
    expect(rows.map((r) => r.actionType)).toEqual([
      ...PANIC_STEP_ORDER.map((s) => `panic.${s}`),
      "panic.run",
    ]);
    for (const row of rows) {
      expect((JSON.parse(row.actionJson) as { runId?: string }).runId).toBe(run?.runId as string);
      expect(row.hitlStatus).toBe("not_required");
    }
  });

  test("no seeded secret appears in the CLI output, the gateway output or the audit rows", () => {
    expect(cliOutput).toHaveLength(4);
    const haystacks = [
      ...cliOutput,
      gatewayLog,
      ...panicAuditRows().map((r) => r.actionJson),
      JSON.stringify(plan),
      JSON.stringify(run),
    ];
    for (const secret of Object.values(SECRETS)) {
      for (const h of haystacks) expect(h).not.toContain(secret);
    }
    // Negative control: the haystack is real text the check would have caught a secret in.
    expect(cliOutput.join("")).toContain(PEER_ID);
  });
});
