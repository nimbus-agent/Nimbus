import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { ENCRYPTED_DISK_DEPS, makeFixKeyringDeps } from "../../test/helpers/doctor-fakes.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import type { CliPlatformPaths } from "../paths.ts";
import type { DoctorBwrapDeps } from "./doctor-bwrap.ts";
import {
  DEMO_FIX_KEYRING_REFUSAL,
  type DoctorCoreDeps,
  type DoctorGatewayState,
  runDoctor,
} from "./doctor-core.ts";

// Single real mkdtemp root; all paths are stubbed (deps never touch disk), so
// these only need to be unique, non-publicly-writable strings (S5443).
const FAKE_ROOT = mkdtempSync(join(tmpdir(), "nimbus-doctor-test-"));
const FAKE_PATHS = {
  runtimeDir: join(FAKE_ROOT, "data"),
  baseConfigDir: join(FAKE_ROOT, "config"),
  profile: { name: "default", separate: false, source: "default" as const },
  configDir: join(FAKE_ROOT, "config"),
  dataDir: join(FAKE_ROOT, "data"),
  logDir: join(FAKE_ROOT, "data", "logs"),
  socketPath: join(FAKE_ROOT, "gateway.sock"),
  extensionsDir: join(FAKE_ROOT, "data", "extensions"),
  tempDir: join(FAKE_ROOT, "temp"),
  sandboxDir: join(FAKE_ROOT, "sandbox"),
};

function makeDeps(overrides: Partial<DoctorCoreDeps> = {}): DoctorCoreDeps {
  return {
    requireProfilePaths: (): CliPlatformPaths => FAKE_PATHS,
    readGatewayState: async (): Promise<DoctorGatewayState | undefined> => undefined,
    isProcessAlive: (): boolean => true,
    gatewayStatePath: (): string => join(FAKE_ROOT, "gateway.json"),
    makeClient: (): IPCClient => createMockIpcClient([]).client,
    fixKeyringDeps: makeFixKeyringDeps(),
    diskEncryptionDeps: ENCRYPTED_DISK_DEPS,
    ...overrides,
  };
}

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runDoctor dispatcher (4 fixture permutations)", () => {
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

  it("no gateway state -> prints not-running and exits 2", async () => {
    await runDoctor([], makeDeps({ readGatewayState: async () => undefined }));
    expect(out.stdout).toContain("[fail] Gateway: not running");
    expect(process.exitCode).toBe(2);
  });

  it("stale pid -> prints stale-state and exits 2", async () => {
    await runDoctor(
      [],
      makeDeps({
        readGatewayState: async () => ({ socketPath: join(FAKE_ROOT, "fake.sock"), pid: 999999 }),
        isProcessAlive: () => false,
      }),
    );
    expect(out.stdout).toContain("[fail] Gateway: stale state");
    expect(out.stdout).toContain("try nimbus stop or remove the state file.");
    expect(process.exitCode).toBe(2);
  });

  it("demo: stale pid -> the stale-state hint stays inside the demo root", async () => {
    await runDoctor(
      [],
      makeDeps({
        requireProfilePaths: (): CliPlatformPaths => ({ ...FAKE_PATHS, demo: true }),
        readGatewayState: async () => ({ socketPath: join(FAKE_ROOT, "fake.sock"), pid: 999999 }),
        isProcessAlive: () => false,
      }),
    );
    expect(out.stdout).toContain("try nimbus --demo stop or remove the state file.");
    expect(process.exitCode).toBe(2);
  });

  it("demo: vault check prints the in-memory line without probing the OS keyring", async () => {
    await runDoctor(
      [],
      makeDeps({
        requireProfilePaths: (): CliPlatformPaths => ({ ...FAKE_PATHS, demo: true }),
        readGatewayState: async () => undefined,
      }),
    );
    expect(out.stdout).toContain(
      "Vault: in-memory (demo root) — the OS credential store is not used",
    );
  });

  it("live gateway + IPC ok -> prints gateway/config/index/health lines", async () => {
    const mock = createMockIpcClient([
      { uptime: 5000 },
      { ok: true, errors: [], warnings: [] },
      { index: { totalItems: 10 }, connectorHealth: [{ connectorId: "github", state: "healthy" }] },
    ]);
    await runDoctor(
      [],
      makeDeps({
        readGatewayState: async () => ({ socketPath: join(FAKE_ROOT, "fake.sock"), pid: 1 }),
        isProcessAlive: () => true,
        makeClient: () => mock.client,
      }),
    );
    expect(out.stdout).toContain("[ok] Gateway: IPC OK");
    expect(out.stdout).toContain("[ok] Config: valid.");
    expect(out.stdout).toContain("[ok] Index: 10 items.");
    expect(out.stdout).toContain("github: healthy");
    // exitCode is not asserted here: the Linux secret-tool vault branch can
    // legitimately set it to 2 on CI, which is orthogonal to this path.
  });

  it("live gateway + IPC throws -> prints IPC-failed and exits 2", async () => {
    const mock = createMockIpcClient([new Error("connection refused")]);
    await runDoctor(
      [],
      makeDeps({
        readGatewayState: async () => ({ socketPath: join(FAKE_ROOT, "fake.sock"), pid: 1 }),
        isProcessAlive: () => true,
        makeClient: () => mock.client,
      }),
    );
    expect(out.stdout).toContain("[fail] Gateway: IPC failed");
    expect(process.exitCode).toBe(2);
  });
});

describe("runDoctor — the sandbox line and the running gateway", () => {
  const LOCAL_OK: DoctorBwrapDeps = {
    platform: "linux",
    findBwrap: () => "/usr/bin/bwrap",
    run: () => ({ code: 0, stderr: "" }),
    apparmorFixApplies: () => false,
    findHelper: () => ({ kind: "found", path: "/usr/lib/nimbus/bin/nimbus-sandbox-helper" }),
    ids: () => ({ uid: 1000, gid: 1000 }),
  };
  const live = {
    readGatewayState: async () => ({ socketPath: join(FAKE_ROOT, "fake.sock"), pid: 1 }),
    isProcessAlive: () => true,
  };
  const sandboxLines = (): string[] => out.stdout.split("\n").filter((l) => l.includes("Sandbox:"));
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

  it("a gateway that refuses outranks a local probe that passed, and the check prints once", async () => {
    const mock = createMockIpcClient([
      { uptime: 1000 },
      { ok: true, errors: [], warnings: [] },
      {
        index: { totalItems: 1 },
        connectorHealth: [],
        sandbox: { platform_capabilities: { network: "refusing", reason: "forwarder down" } },
      },
    ]);
    await runDoctor([], makeDeps({ ...live, makeClient: () => mock.client, bwrapDeps: LOCAL_OK }));
    expect(sandboxLines()).toHaveLength(2);
    expect(sandboxLines()[0]).toBe("[ok] Sandbox: bubblewrap can start sandboxed children.");
    expect(sandboxLines()[1]).toStartWith("[fail] Sandbox: the running gateway refuses");
    expect(out.stdout).not.toContain("declared hosts are enforced");
    expect(process.exitCode).toBe(2);
  });

  it("a gateway whose snapshot carries no posture cannot claim enforcement", async () => {
    const mock = createMockIpcClient([
      { uptime: 1000 },
      { ok: true, errors: [], warnings: [] },
      { index: { totalItems: 1 }, connectorHealth: [] },
    ]);
    await runDoctor([], makeDeps({ ...live, makeClient: () => mock.client, bwrapDeps: LOCAL_OK }));
    expect(sandboxLines()[1]).toBe(
      "[ok] Sandbox: the network forwarder can start here. Start the gateway to confirm enforcement.",
    );
  });

  it("a gateway that enforces is what the enforced line reports", async () => {
    const mock = createMockIpcClient([
      { uptime: 1000 },
      { ok: true, errors: [], warnings: [] },
      {
        index: { totalItems: 1 },
        connectorHealth: [],
        sandbox: { platform_capabilities: { network: "per_host", reason: null } },
      },
    ]);
    await runDoctor([], makeDeps({ ...live, makeClient: () => mock.client, bwrapDeps: LOCAL_OK }));
    expect(sandboxLines()).toEqual([
      "[ok] Sandbox: bubblewrap can start sandboxed children.",
      "[ok] Sandbox: declared hosts are enforced.",
    ]);
  });

  it("a gateway that cannot be reached falls back to the local probe, once", async () => {
    const mock = createMockIpcClient([new Error("connection refused")]);
    await runDoctor([], makeDeps({ ...live, makeClient: () => mock.client, bwrapDeps: LOCAL_OK }));
    expect(sandboxLines()).toHaveLength(2);
    expect(out.stdout).toContain("[fail] Gateway: IPC failed");
  });

  it("no gateway: the local probe alone", async () => {
    await runDoctor([], makeDeps({ bwrapDeps: LOCAL_OK }));
    expect(sandboxLines()).toEqual([
      "[ok] Sandbox: bubblewrap can start sandboxed children.",
      "[ok] Sandbox: the network forwarder can start here. Start the gateway to confirm enforcement.",
    ]);
    expect(out.stdout).toContain("[fail] Gateway: not running");
  });
});

describe("runDoctor --fix-keyring wiring", () => {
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

  it("plain `nimbus doctor` (no flags) never touches fixKeyringDeps", async () => {
    let statCalls = 0;
    let mkdirCalls = 0;
    let queryCalls = 0;
    await runDoctor(
      [],
      makeDeps({
        readGatewayState: async () => undefined,
        fixKeyringDeps: makeFixKeyringDeps({
          statMode: () => {
            statCalls += 1;
            return null;
          },
          mkdirMode: () => {
            mkdirCalls += 1;
          },
          exec: {
            findSecretTool: () => "/usr/bin/secret-tool",
            lookupStderr: () => "",
            hasBinary: () => true,
            runQuery: () => {
              queryCalls += 1;
              return { code: 0, stdout: "", stderr: "" };
            },
          },
        }),
      }),
    );
    // The plain diagnostic sweep ran (proves the flag branch was skipped, not
    // that runDoctor no-op'd for some other reason).
    expect(out.stdout).toContain("[fail] Gateway: not running");
    expect(statCalls).toBe(0);
    expect(mkdirCalls).toBe(0);
    expect(queryCalls).toBe(0);
  });

  // Real behaviour is Linux-only (`runFixKeyringCommand` short-circuits to
  // not-applicable elsewhere), so these assert on the host's real platform()
  // rather than hardcoding one OS — this suite runs on all three in CI.
  it("--fix-keyring replaces the diagnostic sweep and returns the fixer's exit code", async () => {
    await runDoctor(
      ["--fix-keyring"],
      makeDeps({
        fixKeyringDeps: makeFixKeyringDeps({
          statMode: (p) => (p.endsWith("login.keyring") ? 0o600 : null),
        }),
      }),
    );
    expect(out.stdout).not.toContain("Gateway:");
    if (platform() === "linux") {
      expect(out.stdout).toMatch(/already exists/i);
      expect(process.exitCode).not.toBe(0);
    } else {
      expect(out.stdout).toMatch(/not applicable/i);
      expect(process.exitCode).toBe(0);
    }
  });

  // `--fix-keyring` acts on the HOST keyring, which no demo root contains; a demo gateway's vault
  // is the in-memory EphemeralVault (I41 clause 3). Decided from the resolved paths' `demo`, so
  // these inject it there — never through the env var.
  for (const flags of [["--fix-keyring"], ["--fix-keyring", "--dry-run"]]) {
    it(`demo: ${flags.join(" ")} is refused and never touches the keyring fixer`, async () => {
      let fixerCalls = 0;
      const count = (): null => {
        fixerCalls += 1;
        return null;
      };
      await runDoctor(
        flags,
        makeDeps({
          requireProfilePaths: (): CliPlatformPaths => ({ ...FAKE_PATHS, demo: true }),
          fixKeyringDeps: makeFixKeyringDeps({
            statMode: count,
            homeDir: () => {
              fixerCalls += 1;
              return "/home/tester";
            },
            listDir: () => {
              fixerCalls += 1;
              return [];
            },
            exec: {
              findSecretTool: () => {
                fixerCalls += 1;
                return "/usr/bin/secret-tool";
              },
              lookupStderr: () => "",
              hasBinary: () => {
                fixerCalls += 1;
                return true;
              },
              runQuery: () => {
                fixerCalls += 1;
                return { code: 0, stdout: "", stderr: "" };
              },
            },
          }),
        }),
      );
      expect(out.stderr).toContain(DEMO_FIX_KEYRING_REFUSAL);
      expect(out.stderr).toContain("in-memory vault");
      expect(out.stdout).not.toMatch(/not applicable|0700|already exists/i);
      expect(out.stdout).not.toContain("Gateway:");
      expect(fixerCalls).toBe(0);
      expect(process.exitCode).toBe(1);
    });
  }

  it("--fix-keyring does not touch a keyring when credentials are in a sealed file", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-doctor-sealed-"));
    writeFileSync(
      join(configDir, "nimbus.toml"),
      '[vault]\nbackend = "sealed-file"\nkey_file = "/k"\n',
    );
    let calls = 0;
    const count = (): null => {
      calls += 1;
      return null;
    };
    try {
      await runDoctor(
        ["--fix-keyring"],
        makeDeps({
          requireProfilePaths: (): CliPlatformPaths => ({ ...FAKE_PATHS, configDir }),
          fixKeyringDeps: makeFixKeyringDeps({ statMode: count }),
        }),
      );
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
    expect(out.stdout).toMatch(/not applicable.*sealed file/);
    expect(calls).toBe(0);
    expect(process.exitCode).toBe(0);
  });

  it("--fix-keyring stops at a [vault] table the Gateway refuses", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-doctor-sealed-"));
    writeFileSync(join(configDir, "nimbus.toml"), '[vault]\nbackend = "sealed-file"\n');
    try {
      await runDoctor(
        ["--fix-keyring"],
        makeDeps({ requireProfilePaths: (): CliPlatformPaths => ({ ...FAKE_PATHS, configDir }) }),
      );
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
    expect(out.stderr).toMatch(/\[vault\] table.*fix or remove it/);
    expect(process.exitCode).toBe(2);
  });

  it("--fix-keyring --dry-run reports the plan without exit-2 refusal noise", async () => {
    await runDoctor(
      ["--fix-keyring", "--dry-run"],
      makeDeps({ fixKeyringDeps: makeFixKeyringDeps() }),
    );
    if (platform() === "linux") {
      expect(out.stdout).toMatch(/0700/);
    } else {
      expect(out.stdout).toMatch(/not applicable/i);
    }
    expect(process.exitCode).toBe(0);
  });
});

describe("runDoctor — no voice section", () => {
  // The voice subsystem is not reachable in any shipped build (nothing constructs a
  // VoiceService), so doctor no longer checks prerequisites for it — even when a stale
  // nimbus.toml still carries `[voice] enabled = true`.
  let voiceRoot: string;
  let origExitCode: typeof process.exitCode;

  beforeEach(() => {
    out.reset();
    origExitCode = process.exitCode;
    process.exitCode = 0;
    voiceRoot = mkdtempSync(join(tmpdir(), "nimbus-doctor-voice-"));
    mkdirSync(join(voiceRoot, "config"), { recursive: true });
  });

  afterEach(() => {
    process.exitCode = 0;
    try {
      rmSync(voiceRoot, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup; a lingering handle on Windows must not fail the suite
    }
    if (origExitCode !== undefined) process.exitCode = origExitCode;
  });

  it("prints no Voice: line even when nimbus.toml enables [voice]", async () => {
    const configDir = join(voiceRoot, "config");
    writeFileSync(
      join(configDir, "nimbus.toml"),
      ["[voice]", "enabled = true", 'whisper_path = ""'].join("\n"),
      "utf8",
    );
    const voicePaths: CliPlatformPaths = {
      runtimeDir: join(voiceRoot, "data"),
      baseConfigDir: configDir,
      profile: { name: "default", separate: false, source: "default" as const },
      configDir,
      dataDir: join(voiceRoot, "data"),
      logDir: join(voiceRoot, "data", "logs"),
      socketPath: join(voiceRoot, "gateway.sock"),
      extensionsDir: join(voiceRoot, "data", "extensions"),
      tempDir: join(voiceRoot, "temp"),
      sandboxDir: join(voiceRoot, "sandbox"),
    };

    await runDoctor(
      [],
      makeDeps({
        requireProfilePaths: () => voicePaths,
        gatewayStatePath: () => join(voiceRoot, "gateway.json"),
        readGatewayState: async () => undefined,
      }),
    );

    // Positive control: runDoctor really ran past the point where the voice section used to print.
    expect(out.stdout).toContain("[fail] Gateway: not running");
    expect(out.stdout).not.toContain("Voice:");
  });
});
