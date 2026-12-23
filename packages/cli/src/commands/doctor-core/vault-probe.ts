/** The read-only Linux Secret Service probe behind `nimbus doctor`'s Vault line. */

import { platform } from "node:os";

import { readSealedVaultConfig, sealedVaultProblem } from "../../lib/sealed-vault.ts";
import type { SealedVaultPaths } from "../../lib/sealed-vault-rules.ts";
import {
  type DoctorVaultState,
  type DoctorVaultStatus,
  formatDoctorVaultLine,
  SECRETS_NAME,
  VAULT_EXIT_BY_MARK,
  VAULT_REPORT,
} from "./vault-report.ts";

// ---------------------------------------------------------------------------
// Linux Vault health (issue #925)
//
// `Bun.which("secret-tool") !== null` is a PATH check, not a health check.
// libsecret is only a client: it reaches a Secret Service provider over the
// D-Bus session bus, and that provider must expose an unlocked default
// collection before one credential can be stored. On a headless box the binary
// is present and every Vault operation still fails, so doctor must probe the
// service, not the binary.
//
// Measured on ubuntu:24.04 — `secret-tool lookup <absent>` exits 1 with empty
// stderr, and `secret-tool search --all <absent>` exits 0, in the working state
// AND in both broken-collection states. Only the Secret Service itself
// separates them, hence the D-Bus reads below.
// ---------------------------------------------------------------------------

export interface DoctorVaultRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DoctorVaultExec {
  readonly findSecretTool: () => string | null;
  /** Runs `secret-tool` and returns stderr only — stdout is discarded so a looked-up secret cannot leak. */
  readonly lookupStderr: (exe: string, args: readonly string[]) => string;
  readonly hasBinary: (name: string) => boolean;
  readonly runQuery: (cmd: readonly string[]) => DoctorVaultRun;
}

/**
 * Attributes for the read-only probe lookup. `application` is deliberately not
 * `nimbus`, so the lookup cannot match a real credential and cannot create,
 * modify or leave behind anything.
 */
export const DOCTOR_VAULT_PROBE_ATTRS: readonly string[] = [
  "application",
  "nimbus-vault-probe",
  "nimbus-key",
  "__nimbus_secret_service_probe__",
];
const SECRETS_PATH = "/org/freedesktop/secrets";
const SERVICE_IFACE = "org.freedesktop.Secret.Service";
const COLLECTION_IFACE = "org.freedesktop.Secret.Collection";
const VAULT_PROBE_TIMEOUT_MS = 5_000;

const NO_BUS_PATTERN = /autolaunch|DBUS_SESSION_BUS_ADDRESS/i;
const NO_PROVIDER_PATTERN = /not provided by|ServiceUnknown/i;
const OBJECT_PATH_PATTERN = /(?:^|\s)(?:object path|o)\s+"([^"]*)"/m;
const BOOL_PATTERN = /(?:^|\s)(?:boolean|b)\s+(true|false)\b/m;

function secretServiceCommands(kind: "default-collection" | "locked", path: string): string[][] {
  const dest = `--dest=${SECRETS_NAME}`;
  if (kind === "default-collection") {
    return [
      [
        "busctl",
        "--user",
        "call",
        SECRETS_NAME,
        SECRETS_PATH,
        SERVICE_IFACE,
        "ReadAlias",
        "s",
        "default",
      ],
      [
        "dbus-send",
        "--session",
        "--print-reply",
        dest,
        SECRETS_PATH,
        `${SERVICE_IFACE}.ReadAlias`,
        "string:default",
      ],
    ];
  }
  return [
    ["busctl", "--user", "get-property", SECRETS_NAME, path, COLLECTION_IFACE, "Locked"],
    [
      "dbus-send",
      "--session",
      "--print-reply",
      dest,
      path,
      "org.freedesktop.DBus.Properties.Get",
      `string:${COLLECTION_IFACE}`,
      "string:Locked",
    ],
  ];
}

function askSecretService(
  exec: DoctorVaultExec,
  kind: "default-collection" | "locked",
  path: string,
): DoctorVaultRun | null {
  for (const cmd of secretServiceCommands(kind, path)) {
    const bin = cmd[0];
    if (bin !== undefined && exec.hasBinary(bin)) {
      return exec.runQuery(cmd);
    }
  }
  return null;
}

function stateFromDiagnostic(text: string): DoctorVaultState | null {
  if (NO_BUS_PATTERN.test(text)) return "no-session-bus";
  if (NO_PROVIDER_PATTERN.test(text)) return "no-secret-service";
  return null;
}

function collectionState(exec: DoctorVaultExec): { state: DoctorVaultState; detail: string } {
  const alias = askSecretService(exec, "default-collection", SECRETS_PATH);
  if (alias === null) {
    return { state: "unverified", detail: "no busctl or dbus-send available" };
  }
  if (alias.code !== 0) {
    return {
      state: stateFromDiagnostic(alias.stderr) ?? "unverified",
      detail: alias.stderr.trim(),
    };
  }
  const path = OBJECT_PATH_PATTERN.exec(alias.stdout)?.[1];
  if (path === undefined) {
    return { state: "unverified", detail: alias.stdout.trim() };
  }
  if (path === "/") {
    return { state: "no-collection", detail: `${SECRETS_NAME} has no default collection` };
  }
  const locked = askSecretService(exec, "locked", path);
  if (locked?.code !== 0) {
    return { state: "unverified", detail: locked?.stderr.trim() ?? "" };
  }
  const flag = BOOL_PATTERN.exec(locked.stdout)?.[1];
  if (flag === undefined) {
    return { state: "unverified", detail: locked.stdout.trim() };
  }
  return flag === "true" ? { state: "locked", detail: path } : { state: "ok", detail: path };
}

export function doctorVaultStatus(
  os: string,
  exec: DoctorVaultExec = createDoctorVaultExec(),
): DoctorVaultStatus {
  const toStatus = (state: DoctorVaultState, detail: string): DoctorVaultStatus => ({
    state,
    detail,
    exit: VAULT_EXIT_BY_MARK[VAULT_REPORT[state].mark] ?? 2,
  });
  if (os !== "linux") {
    return toStatus("not-applicable", os);
  }
  const exe = exec.findSecretTool();
  if (exe === null) {
    return toStatus("not-installed", "");
  }
  const stderr = exec.lookupStderr(exe, ["lookup", ...DOCTOR_VAULT_PROBE_ATTRS]).trim();
  const early = stateFromDiagnostic(stderr);
  if (early !== null) {
    return toStatus(early, stderr);
  }
  const { state, detail } = collectionState(exec);
  return toStatus(state, detail);
}

export function doctorVaultLine(
  os: string,
  exec: DoctorVaultExec = createDoctorVaultExec(),
): string {
  return formatDoctorVaultLine(doctorVaultStatus(os, exec));
}

/**
 * `keepStdout: false` leaves stdout unpiped entirely — used for the secret-tool
 * lookup so a matched secret has nowhere to go.
 */
function spawnCapture(
  cmd: readonly string[],
  keepStdout: boolean,
  timeoutMs: number = VAULT_PROBE_TIMEOUT_MS,
): DoctorVaultRun {
  try {
    const p = Bun.spawnSync({
      cmd: [...cmd],
      stdout: keepStdout ? "pipe" : "ignore",
      stderr: "pipe",
      timeout: timeoutMs,
    });
    // stdout is undefined whenever it was not piped, so this is "" by construction.
    return {
      code: p.exitCode,
      stdout: p.stdout?.toString() ?? "",
      stderr: p.stderr.toString(),
    };
  } catch (err) {
    return { code: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * `timeoutMs` defaults to the short probe timeout used for the read-only
 * Vault health check. `--fix-keyring` (`doctor-fix-keyring.ts`) passes a much
 * longer budget: it spawns a whole `dbus-run-session` + `gnome-keyring-daemon`
 * round trip, not a single D-Bus property read.
 */
export function createDoctorVaultExec(timeoutMs: number = VAULT_PROBE_TIMEOUT_MS): DoctorVaultExec {
  return {
    findSecretTool: () => Bun.which("secret-tool"),
    lookupStderr: (exe, args) => spawnCapture([exe, ...args], false, timeoutMs).stderr,
    hasBinary: (name) => Bun.which(name) !== null,
    runQuery: (cmd) => spawnCapture(cmd, true, timeoutMs),
  };
}

/** The demo gateway's Vault is an `EphemeralVault` — nothing to probe on disk or over D-Bus. */
const DEMO_VAULT_LINE = "Vault: in-memory (demo root) — the OS credential store is not used";

const SEALED_KEY_FROM = {
  "key-file": "key from a key file",
  "systemd-credential": "key from systemd",
  passphrase: "key from a passphrase, asked for by nimbus start",
  invalid: "",
} as const;

/** The configured sealed vault's status, or null when this install uses the system store. */
export function doctorSealedVaultStatus(
  paths: SealedVaultPaths,
  os: NodeJS.Platform = platform(),
): DoctorVaultStatus | null {
  const config = readSealedVaultConfig(paths.configDir);
  if (config === null) return null;
  const problem = sealedVaultProblem(paths, config, os);
  if (problem !== null) return { state: "sealed-file-problem", exit: 2, detail: problem };
  return { state: "sealed-file", exit: 0, detail: SEALED_KEY_FROM[config.kind] };
}

export function doctorPrintVaultCheck(demo: boolean, paths: SealedVaultPaths): number {
  if (demo) {
    console.log(DEMO_VAULT_LINE);
    return 0;
  }
  // One probe per run: the Secret Service reads shell out, so never re-probe
  // just to render the line.
  const status = doctorSealedVaultStatus(paths) ?? doctorVaultStatus(platform());
  console.log(formatDoctorVaultLine(status));
  return status.exit;
}
