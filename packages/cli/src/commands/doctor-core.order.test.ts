import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { ENCRYPTED_DISK_DEPS, makeFixKeyringDeps } from "../../test/helpers/doctor-fakes.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import type { CliPlatformPaths } from "../paths.ts";
import type { DoctorBwrapDeps } from "./doctor-bwrap.ts";
import { runDoctor } from "./doctor-core.ts";

/** The whole sweep against a gateway that answers every check: which checks run, and in what order. */

const ROOT = join("nimbus-doctor-order");
const PATHS: CliPlatformPaths = {
  runtimeDir: join(ROOT, "data"),
  baseConfigDir: join(ROOT, "config"),
  profile: { name: "default", separate: false, source: "default" as const },
  configDir: join(ROOT, "config"),
  dataDir: join(ROOT, "data"),
  logDir: join(ROOT, "data", "logs"),
  socketPath: join(ROOT, "gateway.sock"),
  extensionsDir: join(ROOT, "data", "extensions"),
  tempDir: join(ROOT, "temp"),
  sandboxDir: join(ROOT, "sandbox"),
  // Demo keeps the vault line independent of the operating system running the test.
  demo: true,
};

const LOCAL_OK: DoctorBwrapDeps = {
  platform: "linux",
  findBwrap: () => "/usr/bin/bwrap",
  run: () => ({ code: 0, stderr: "" }),
  apparmorFixApplies: () => false,
  findHelper: () => ({ kind: "found", path: "/usr/lib/nimbus/bin/nimbus-sandbox-helper" }),
  ids: () => ({ uid: 1000, gid: 1000 }),
};

const SNAPSHOT = {
  index: { totalItems: 7 },
  connectorHealth: [{ connectorId: "github", state: "degraded" }],
  embedding: { state: "warming", elapsedMs: 2000 },
  vectorSearch: { loaded: true },
  configLayers: { runningProfile: "work", markerProfile: "home", layers: [] },
  vaultRecovery: { unreadableKeys: ["github.pat"], recoveryCommands: [] },
};

function gateway(answers: Record<string, unknown>): { client: IPCClient; methods: string[] } {
  const methods: string[] = [];
  const client = {
    connect: async (): Promise<void> => {},
    disconnect: async (): Promise<void> => {},
    call: async <T>(method: string): Promise<T> => {
      methods.push(method);
      if (method in answers) return answers[method] as T;
      throw new Error("down");
    },
  };
  return { client: client as unknown as IPCClient, methods };
}

const out = captureOutput();
afterAll(() => out.restore());

describe("runDoctor — the order of the checks", () => {
  let origExitCode: typeof process.exitCode;
  beforeEach(() => {
    out.reset();
    origExitCode = process.exitCode;
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
    if (origExitCode !== undefined) process.exitCode = origExitCode;
  });

  it("asks the gateway and prints in a fixed order", async () => {
    const mock = gateway({
      "gateway.ping": { uptime: 5000 },
      "config.validate": { ok: true, errors: [], warnings: ["odd key"] },
      "diag.snapshot": SNAPSHOT,
      "index.health": { confidence: 90 },
      "filesystem.rootsStatus": {
        roots: [{ path: "/gone", state: "missing", codeIndex: false, fromConfig: true }],
      },
      "oncall.pushedList": { enabled: true, identity: "unresolved" },
      "oncall.pushedGet": {
        brief: {
          delivery: { chatops: { outcome: "skipped", reason: "ns has no notify channels" } },
        },
      },
      "pack.list": {
        profile: "work",
        installed: [
          { id: "sre", version: "1.0.0", updateAvailable: true, bundledVersion: "1.1.0" },
        ],
      },
    });

    await runDoctor([], {
      requireProfilePaths: () => PATHS,
      readGatewayState: async () => ({ socketPath: join(ROOT, "fake.sock"), pid: 1 }),
      isProcessAlive: () => true,
      gatewayStatePath: () => join(ROOT, "gateway.json"),
      makeClient: () => mock.client,
      fixKeyringDeps: makeFixKeyringDeps(),
      diskEncryptionDeps: ENCRYPTED_DISK_DEPS,
      bwrapDeps: LOCAL_OK,
    });

    expect(mock.methods).toEqual([
      "gateway.ping",
      "config.validate",
      "honeytoken.status",
      "diag.snapshot",
      "index.health",
      "filesystem.rootsStatus",
      "oncall.pushedList",
      "oncall.pushedGet",
      "notifications.status",
      "capture.status",
      "briefing.status",
      "extension.list",
      "extension.audit",
      "registry.list",
      "trust.status",
      "migration.list",
      "pack.list",
    ]);
    // The Bun, data dir, vault, disk and sandbox lines come first and are pinned by their own tests.
    const lines = out.stdout.split("\n").filter((l) => l !== "");
    const from = lines.findIndex((l) => l.startsWith("[ok] Gateway: IPC OK"));
    expect(lines.slice(from)).toEqual([
      "[ok] Gateway: IPC OK (uptime ~5s).",
      "[warn] Config: odd key",
      "[ok] Sandbox: bubblewrap can start sandboxed children.",
      "[ok] Sandbox: the network forwarder can start here. Start the gateway to confirm enforcement.",
      '[warn] profile: marker says "home" but the gateway runs "work" — restart to apply',
      "[ok] Index: 7 items.",
      "[ok] Index confidence: 90/100.",
      "[warn] Folder missing: /gone",
      "[warn] On-call push is enabled but your identity is unresolved, so no incident can be selected. Set [user] me_person_id in nimbus.toml or `git config user.email`.",
      '[warn] The newest pushed brief was not posted to ChatOps: ns has no notify channels. Add notify channels for that namespace in the org policy ([policy.chatops.channel."<id>"] notify).',
      "[warn] Notifications: status check failed (down).",
      "[warn] MCP capture sink: status check failed (down).",
      "[warn] Morning briefing: status check failed (down).",
      "[warn] Extensions: status check failed (down).",
      "[warn] Extensions: network observation check failed (down).",
      "[warn] Extension registries: status check failed (down).",
      "[warn] Trust feed: status check failed (down).",
      "[warn] Connector migration: status check failed (down).",
      '[info] pack updates available (profile "work"): sre 1.0.0 -> 1.1.0. Re-install with: nimbus pack install <id>',
      "[warn] Embeddings: still loading (2s) — semantic search is not available yet.",
      "[ok] Vector search: sqlite-vec loaded.",
      "Connector health:",
      "  [warn] github: degraded",
      "[fail] Vault: 1 saved secret(s) cannot be read by this Nimbus build (a different build stored them).",
    ]);
    expect(process.exitCode).toBe(1);
  });
});
