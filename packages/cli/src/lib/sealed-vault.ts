import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { keyFileProblem, type SealedVaultPaths, storeProblem } from "./sealed-vault-rules.ts";

/**
 * What the CLI may know about a sealed vault: which source its key comes from, read from
 * `nimbus.toml`. It never opens the store or the key; the gateway is the only Vault writer, and its
 * own strict reader (`config/vault-backend.ts`) decides whether the table is valid.
 */
export type SealedVaultConfig =
  | { readonly kind: "key-file"; readonly path: string }
  | { readonly kind: "systemd-credential" }
  | { readonly kind: "passphrase" }
  | { readonly kind: "invalid" };

const KEYS: ReadonlySet<string> = new Set(["backend", "key_file", "key_source"]);

/** `[vault]`; null when there is none; "broken" when it is there and cannot be read. */
function vaultTable(configDir: string): Readonly<Record<string, unknown>> | "broken" | null {
  let text: string;
  try {
    text = readFileSync(join(configDir, "nimbus.toml"), "utf8");
  } catch (e) {
    // Only a missing file means no table: the gateway refuses to start on one it cannot read.
    return e instanceof Error && "code" in e && e.code === "ENOENT" ? null : "broken";
  }
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch {
    const named = text.split("\n").some((line) => /^[\s["']*vault(?![\w-])/.test(line));
    return named ? "broken" : null;
  }
  if (parsed === null || typeof parsed !== "object" || !("vault" in parsed)) return null;
  const { vault } = parsed;
  return vault !== null && typeof vault === "object" ? { ...vault } : "broken";
}

export function readSealedVaultConfig(configDir: string): SealedVaultConfig | null {
  const table = vaultTable(configDir);
  if (table === null) return null;
  if (table === "broken" || table["backend"] !== "sealed-file") return { kind: "invalid" };
  if (Object.keys(table).some((k) => !KEYS.has(k))) return { kind: "invalid" };
  const path = table["key_file"];
  const source = table["key_source"];
  if (typeof path === "string" && isAbsolute(path) && source === undefined)
    return { kind: "key-file", path };
  if (path === undefined && (source === "systemd-credential" || source === "passphrase")) {
    return { kind: source };
  }
  return { kind: "invalid" };
}

/**
 * Why a gateway started from this process would find no key, or null. systemd hands a credential only
 * to the service it starts, so anything else must refuse BEFORE it stops or starts a gateway.
 */
export function systemdStartRefusal(
  configDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (readSealedVaultConfig(configDir)?.kind !== "systemd-credential") return null;
  const dir = env["CREDENTIALS_DIRECTORY"];
  if (dir !== undefined && dir !== "") return null;
  return "This Nimbus gets its vault key from systemd, so only systemd can start its gateway. Use `systemctl restart` (or `systemctl --user restart`) on its service.";
}

/** Why a command must not stop the running gateway to start it again: it could not, or null. */
export function gatewayRestartRefusal(
  configDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (readSealedVaultConfig(configDir)?.kind === "invalid") {
    return "The [vault] table in nimbus.toml cannot be read, so the gateway might not start again. Fix it first.";
  }
  return systemdStartRefusal(configDir, env);
}

/** Why an update must not stop the running gateway: this process could not start it again. */
export function updateRestartRefusal(
  configDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (readSealedVaultConfig(configDir)?.kind === "invalid") {
    return "The [vault] table in nimbus.toml cannot be read, so the gateway might not start again. Fix it, then update.";
  }
  const refusal = systemdStartRefusal(configDir, env);
  return refusal === null
    ? null
    : `${refusal} Stop the service, run \`nimbus update\`, then start it.`;
}

/** The first thing wrong with the store or key file that shows without reading either, or null. */
export function sealedVaultProblem(
  paths: SealedVaultPaths,
  config: SealedVaultConfig,
  os: NodeJS.Platform = process.platform,
): string | null {
  if (config.kind === "invalid") return "the [vault] table is not one the Gateway accepts";
  if (os !== "linux") return "a sealed vault is for Linux only";
  const uid = process.getuid?.() ?? -1;
  const store = storeProblem(paths.configDir, uid);
  if (store !== null) return `the sealed vault ${store}`;
  if (config.kind !== "key-file") return null;
  const key = keyFileProblem(config.path, paths, uid);
  return key === null ? null : `its key file ${key}`;
}
