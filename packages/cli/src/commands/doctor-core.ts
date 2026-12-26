import { platform } from "node:os";
import type { IPCClient } from "../ipc-client/index.ts";
import { nimbusCommand } from "../lib/demo-hint.ts";
import { readFolderNotices } from "../lib/folder-notice.ts";
import { gatewayStartCommand } from "../lib/gateway-not-running.ts";
import { honeytokenNoticeLines, readHoneytokenNotice } from "../lib/honeytoken-notice.ts";
import { readSealedVaultConfig } from "../lib/sealed-vault.ts";
import type { CliPlatformPaths } from "../paths.ts";
import { doctorPrintBunCheck } from "./doctor-bun-check.ts";
import {
  createDoctorBwrapDeps,
  type DoctorBwrapDeps,
  doctorPrintLinuxSandbox,
  gatewaySandboxPosture,
} from "./doctor-bwrap.ts";
import {
  doctorPrintConfigValidation,
  doctorPrintIndexConfidence,
  doctorPrintIndexFromSnapshot,
} from "./doctor-core/config-and-index.ts";
import { doctorPrintHealthFromSnapshot } from "./doctor-core/connector-health.ts";
import {
  doctorPrintBriefing,
  doctorPrintCaptures,
  doctorPrintNotifications,
} from "./doctor-core/delivery-status.ts";
import {
  doctorPrintExtensionObservation,
  doctorPrintExtensions,
  doctorPrintMigrations,
  doctorPrintRegistries,
  doctorPrintTrust,
} from "./doctor-core/extension-status.ts";
import { doctorPrintOncallPush } from "./doctor-core/oncall-push.ts";
import { doctorPrintPackUpdates, doctorPrintProfile } from "./doctor-core/profile.ts";
import {
  doctorPrintEmbeddingFromSnapshot,
  doctorPrintVectorSearchFromSnapshot,
} from "./doctor-core/semantic-search.ts";
import { doctorPrintVaultCheck } from "./doctor-core/vault-probe.ts";
import { type DiskEncryptionDeps, doctorPrintDiskEncryption } from "./doctor-disk-encryption.ts";
import { type FixKeyringDeps, runFixKeyringCommand } from "./doctor-fix-keyring.ts";
import { doctorPrintVaultRecoveryFromSnapshot } from "./doctor-vault-recovery.ts";

export {
  DOCTOR_LOW_CONFIDENCE_THRESHOLD,
  doctorPrintConfigValidation,
  doctorPrintIndexConfidence,
  doctorPrintIndexFromSnapshot,
} from "./doctor-core/config-and-index.ts";
export {
  doctorPrintHealthFromSnapshot,
  healthStateMark,
  worstHealthSeverity,
} from "./doctor-core/connector-health.ts";
export {
  doctorPrintBriefing,
  doctorPrintCaptures,
  doctorPrintNotifications,
} from "./doctor-core/delivery-status.ts";
export {
  doctorPrintExtensionObservation,
  doctorPrintExtensions,
  doctorPrintMigrations,
  doctorPrintRegistries,
  doctorPrintTrust,
} from "./doctor-core/extension-status.ts";
export { doctorPrintOncallPush } from "./doctor-core/oncall-push.ts";
export { doctorPrintPackUpdates, doctorPrintProfile } from "./doctor-core/profile.ts";
export {
  doctorPrintEmbeddingFromSnapshot,
  doctorPrintVectorSearchFromSnapshot,
} from "./doctor-core/semantic-search.ts";
export {
  createDoctorVaultExec,
  DOCTOR_VAULT_PROBE_ATTRS,
  type DoctorVaultExec,
  type DoctorVaultRun,
  doctorVaultLine,
  doctorVaultStatus,
} from "./doctor-core/vault-probe.ts";
export {
  type DoctorVaultState,
  type DoctorVaultStatus,
  formatDoctorVaultLine,
} from "./doctor-core/vault-report.ts";

export interface DoctorGatewayState {
  readonly socketPath: string;
  readonly pid: number;
}

const INVALID_VAULT_TABLE_LINE =
  "[fail] --fix-keyring: nothing was done. The [vault] table in nimbus.toml is not one the Gateway accepts; fix or remove it first.";
const SEALED_FIX_KEYRING_LINE =
  "[ok] --fix-keyring: not applicable — this install keeps its credentials in a sealed file, not a keyring.";

export interface DoctorCoreDeps {
  readonly getCliPlatformPaths: () => CliPlatformPaths;
  readonly readGatewayState: (paths: CliPlatformPaths) => Promise<DoctorGatewayState | undefined>;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly gatewayStatePath: (paths: CliPlatformPaths) => string;
  readonly makeClient: (socketPath: string) => IPCClient;
  /** DI seam for `--fix-keyring` (headless Linux Secret Service fix, #1168) — see doctor-fix-keyring.ts. */
  readonly fixKeyringDeps: FixKeyringDeps;
  /** DI seam for the Linux bubblewrap check; production passes none and gets the real probe. */
  readonly bwrapDeps?: DoctorBwrapDeps;
  /** DI seam for the disk-encryption line; production passes none and gets the real probe. */
  readonly diskEncryptionDeps?: DiskEncryptionDeps;
}

/** A missing folder is a warning that fails the run; one that adds nothing is only a warning. */
async function doctorPrintFolders(client: IPCClient): Promise<number> {
  let exit = 0;
  for (const notice of await readFolderNotices(client)) {
    console.log(`[warn] ${notice.line}`);
    if (notice.missing) exit = 1;
  }
  return exit;
}

/**
 * `onSnapshot` runs on the `diag.snapshot` result, which is the one place a running gateway states
 * whether it enforces a connector's declared hosts. It returns its own exit severity.
 */
async function doctorRunGatewayRpcs(
  client: IPCClient,
  onSnapshot: (snap: unknown) => number,
): Promise<number> {
  const ping = await client.call<{ uptime?: number }>("gateway.ping", {});
  const uptime = typeof ping.uptime === "number" && Number.isFinite(ping.uptime) ? ping.uptime : 0;
  console.log(`[ok] Gateway: IPC OK (uptime ~${String(Math.round(uptime / 1000))}s).`);

  const val = await client.call<{ ok: boolean; errors: string[]; warnings: string[] }>(
    "config.validate",
    {},
  );
  let exit = doctorPrintConfigValidation(val);
  for (const line of honeytokenNoticeLines(await readHoneytokenNotice(client))) {
    console.log(`[warn] ${line}`);
    exit = Math.max(exit, 1);
  }

  const snap = await client.call<{
    index?: { totalItems?: unknown };
    connectorHealth?: unknown;
    embedding?: unknown;
    vectorSearch?: unknown;
    configLayers?: unknown;
    vaultRecovery?: unknown;
  }>("diag.snapshot", {});
  exit = Math.max(exit, onSnapshot(snap));
  exit = Math.max(exit, doctorPrintProfile(snap.configLayers));
  exit = Math.max(exit, doctorPrintIndexFromSnapshot(snap));
  // A second call, not a `diag.snapshot` field: the health report is several GROUP BY scans over
  // `item`, and the desktop polls `diag.snapshot`, so every poll would pay for one doctor line.
  // Tolerant of a gateway without the method: an older binary answers -32601, doctor stays quiet.
  const health = await client
    .call<{ confidence?: unknown; confidenceUnavailableReason?: unknown }>("index.health", {})
    .catch(() => ({}) as { confidence?: unknown; confidenceUnavailableReason?: unknown });
  exit = Math.max(exit, doctorPrintIndexConfidence(health));
  exit = Math.max(exit, await doctorPrintFolders(client));
  const push = await client
    .call<{ enabled?: unknown; identity?: unknown; chatops?: unknown }>("oncall.pushedList", {
      limit: 1,
    })
    .catch(() => ({}) as { enabled?: unknown; identity?: unknown; chatops?: unknown });
  // The newest brief's `delivery.chatops` is the only place a zero-channel namespace shows up.
  // Fetched only when push is on; an older gateway (or none yet) yields undefined, which is quiet.
  const newest =
    push.enabled === true
      ? await client
          .call<{ brief?: unknown }>("oncall.pushedGet", {})
          .then((g) => g.brief)
          .catch(() => undefined)
      : undefined;
  exit = Math.max(exit, doctorPrintOncallPush(push, newest));
  exit = Math.max(exit, await doctorPrintNotifications(client));
  exit = Math.max(exit, await doctorPrintCaptures(client));
  exit = Math.max(exit, await doctorPrintBriefing(client));
  exit = Math.max(exit, await doctorPrintExtensions(client));
  exit = Math.max(exit, await doctorPrintExtensionObservation(client));
  exit = Math.max(exit, await doctorPrintRegistries(client));
  exit = Math.max(exit, await doctorPrintTrust(client));
  exit = Math.max(exit, await doctorPrintMigrations(client));
  await doctorPrintPackUpdates(client);
  // Reported BEFORE connector health: a dead embedding runtime disables semantic search for the
  // whole gateway run, which outranks any one connector being unreachable.
  exit = Math.max(exit, doctorPrintEmbeddingFromSnapshot(snap));
  // sqlite-vec next, for the same reason: it is the other half of semantic search.
  exit = Math.max(exit, doctorPrintVectorSearchFromSnapshot(snap));
  exit = Math.max(exit, doctorPrintHealthFromSnapshot(snap));
  exit = Math.max(exit, doctorPrintVaultRecoveryFromSnapshot(snap));
  return exit;
}

/** Printed instead of running `--fix-keyring` in the demo root (I41 clause 3). */
export const DEMO_FIX_KEYRING_REFUSAL =
  "Refusing --fix-keyring in the demo: the demo uses an in-memory vault, not the OS keyring. " +
  "Run `nimbus doctor --fix-keyring` without --demo to repair the real keyring.";

/** The sandbox line is printed once; `printed` records whether the gateway's own answer already did. */
interface DoctorSandboxLine {
  printed: boolean;
  print: (snap: unknown) => number;
}

/** The checks that need a live gateway. Falls back to the probe-only sandbox line if none was printed. */
async function doctorGatewaySection(
  deps: DoctorCoreDeps,
  state: DoctorGatewayState,
  sandbox: DoctorSandboxLine,
): Promise<number> {
  let exit = 0;
  const client = deps.makeClient(state.socketPath);
  try {
    await client.connect();
    exit = Math.max(exit, await doctorRunGatewayRpcs(client, sandbox.print));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`[fail] Gateway: IPC failed — ${msg}`);
    exit = Math.max(exit, 2);
  } finally {
    await client.disconnect().catch(() => {});
  }
  if (!sandbox.printed) exit = Math.max(exit, sandbox.print(undefined));
  return exit;
}

export async function runDoctor(args: string[], deps: DoctorCoreDeps): Promise<void> {
  // Resolved FIRST, before any branch: `--fix-keyring` must know whether this is the demo root,
  // and that is decided by the resolved paths' `demo` field — never the env var.
  const paths = deps.getCliPlatformPaths();

  // Strictly opt-in: a plain `nimbus doctor` never touches `fixKeyringDeps` and
  // stays read-only. Only an explicit `--fix-keyring` runs the fixer, and it
  // replaces the normal diagnostic sweep rather than running alongside it.
  if (args.includes("--fix-keyring")) {
    // The fixer acts on the HOST keyring (Linux libsecret/D-Bus), which is not under any demo
    // root: a demo gateway's vault is the in-process EphemeralVault (I41 clause 3), so there is
    // nothing demo-side to repair and everything real to damage. Refused, dry run included, so
    // the demo never even probes the real keyring.
    if (paths.demo === true) {
      console.error(DEMO_FIX_KEYRING_REFUSAL);
      process.exitCode = 1;
      return;
    }
    const sealed = readSealedVaultConfig(paths.configDir);
    if (sealed?.kind === "invalid") {
      console.error(INVALID_VAULT_TABLE_LINE);
      process.exitCode = 2;
      return;
    }
    if (sealed !== null) {
      console.log(SEALED_FIX_KEYRING_LINE);
      process.exitCode = 0;
      return;
    }
    const dryRun = args.includes("--dry-run");
    const result = runFixKeyringCommand(platform(), deps.fixKeyringDeps, { dryRun });
    for (const line of result.lines) {
      console.log(line);
    }
    process.exitCode = result.exit;
    return;
  }

  let exit = 0;
  exit = Math.max(exit, doctorPrintBunCheck());

  console.log(`Data dir: ${paths.dataDir}`);
  console.log(`Gateway state file: ${deps.gatewayStatePath(paths)}`);

  exit = Math.max(exit, doctorPrintVaultCheck(paths.demo === true, paths));
  exit = Math.max(exit, doctorPrintDiskEncryption(paths.dataDir, deps.diskEncryptionDeps));
  // The sandbox line is printed once. With a gateway running it waits for that gateway's own answer,
  // which outranks this process's probe (a copy of the gateway's start that can pass where the
  // gateway refuses); with none, or when the gateway cannot be asked, the probe decides alone.
  const bwrapDeps = deps.bwrapDeps ?? createDoctorBwrapDeps(platform());
  const sandbox: DoctorSandboxLine = {
    printed: false,
    print: (snap: unknown): number => {
      sandbox.printed = true;
      return doctorPrintLinuxSandbox(bwrapDeps, gatewaySandboxPosture(snap));
    },
  };

  const state = await deps.readGatewayState(paths);
  const live = state !== undefined && deps.isProcessAlive(state.pid);
  if (!live) exit = Math.max(exit, sandbox.print(undefined));
  if (state !== undefined && live) {
    exit = Math.max(exit, await doctorGatewaySection(deps, state, sandbox));
  } else if (state === undefined) {
    console.log(
      `[fail] Gateway: not running (no gateway.json — start with: ${gatewayStartCommand(paths.demo === true)}).`,
    );
    exit = Math.max(exit, 2);
  } else {
    console.log(
      `[fail] Gateway: stale state (pid ${String(state.pid)} is not running) — try ${nimbusCommand("stop", paths.demo === true)} or remove the state file.`,
    );
    exit = Math.max(exit, 2);
  }

  process.exitCode = exit;
}
