import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseExtensionManifestJson } from "@nimbus-dev/registry-format";
import { type ExtensionManifest, runContractTests } from "@nimbus-dev/sdk";

export const MANIFEST = "nimbus.extension.json";

export type TestArgs = { root: string };

export function parseTestArgs(args: string[], cwd: string = process.cwd()): TestArgs {
  const rootArg = args[0]?.trim() ?? "";
  return { root: rootArg === "" ? cwd : rootArg };
}

export function loadAndValidateManifest(root: string): Record<string, unknown> {
  const manifestPath = join(root, MANIFEST);
  if (!existsSync(manifestPath)) {
    throw new Error(`No ${MANIFEST} in ${root}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch {
    throw new Error(`Invalid JSON in ${manifestPath}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid manifest root in ${manifestPath}`);
  }
  return raw as Record<string, unknown>;
}

/**
 * Fields only the old connector-contract manifest has. The current `nimbus.extension.json` (what
 * `nimbus scaffold extension` writes and the registry parses) names the entry `entry`, keeps
 * `permissions` an object, and has none of these.
 */
const LEGACY_CONNECTOR_FIELDS = ["displayName", "hitlRequired", "minNimbusVersion", "runtime"];

/** True when the manifest is the legacy connector shape the SDK contract tests validate. */
export function isLegacyConnectorManifest(raw: Record<string, unknown>): boolean {
  return LEGACY_CONNECTOR_FIELDS.some((k) => k in raw);
}

/**
 * Validate the manifest by its shape: the current extension manifest through the same parser the
 * registry and `nimbus extension install` use, the legacy connector manifest through the SDK's
 * contract tests. Rejects with the violation.
 */
export async function validateManifest(raw: Record<string, unknown>): Promise<void> {
  if (isLegacyConnectorManifest(raw)) {
    // Awaited: `runContractTests` is async and REJECTS on a violation. Left floating, a broken
    // manifest went on to run the extension's own tests and print "Extension contract OK.", with
    // the violation surfacing only as an unhandled rejection.
    await runContractTests(raw as unknown as ExtensionManifest);
    return;
  }
  // A freshly scaffolded `--publisher` manifest names the publisher but is not signed yet (signing
  // happens at publish), and the parser requires the pair. Check the rest of it.
  const unsigned = raw["publisher"] !== undefined && raw["signature"] === undefined;
  const checked = { ...raw };
  if (unsigned) delete checked["publisher"];
  try {
    parseExtensionManifestJson(JSON.stringify(checked));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${MANIFEST}: ${message}`);
  }
}

/**
 * The runtime that executes the extension's `test` script. A source checkout runs under Bun, where
 * `process.execPath` is Bun itself; the compiled `nimbus` binary is not Bun, so Bun has to be
 * found on PATH.
 */
export function resolveBunCommand(
  execPath: string = process.execPath,
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
): string {
  const exe = execPath.replaceAll("\\", "/").split("/").pop() ?? "";
  if (/^bun(\.exe)?$/i.test(exe)) return execPath;
  const found = which("bun");
  if (found !== null) return found;
  throw new Error(
    "Bun is required to run the extension's tests but was not found on PATH. Install it from https://bun.sh and re-run 'nimbus test'.",
  );
}

export function getTestScript(pkgPath: string): string | undefined {
  if (!existsSync(pkgPath)) {
    return undefined;
  }
  let pkgRaw: unknown;
  try {
    pkgRaw = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    return undefined;
  }
  const scripts =
    pkgRaw !== null && typeof pkgRaw === "object" && !Array.isArray(pkgRaw)
      ? (pkgRaw as { scripts?: unknown }).scripts
      : undefined;
  const testScript =
    scripts !== null && typeof scripts === "object" && !Array.isArray(scripts)
      ? (scripts as { test?: unknown }).test
      : undefined;
  if (typeof testScript === "string" && testScript.trim() !== "") {
    return testScript;
  }
  return undefined;
}

export async function runTest(args: string[]): Promise<void> {
  const { root } = parseTestArgs(args);
  await validateManifest(loadAndValidateManifest(root));

  const pkgPath = join(root, "package.json");
  const testScript = getTestScript(pkgPath);
  if (testScript !== undefined) {
    const bun = resolveBunCommand();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(bun, ["test"], {
        cwd: root,
        stdio: "inherit",
        shell: false,
      });
      (child as unknown as EventEmitter).on("error", (err: Error) => {
        reject(err);
      });
      (child as unknown as EventEmitter).on("close", (code: number | null) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`bun test exited with code ${String(code)}`));
        }
      });
    });
  }

  console.log("Extension contract OK.");
}
