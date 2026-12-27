// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-roots.ts
// Where the IaC runner keeps its run directories, the folders no approved Terraform directory may
// overlap, which plan files are its own and which change sets a discard may name. The two roots are
// re-exported from `iac-runner.ts`.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { PlatformPaths } from "../../../platform/paths.ts";
import { effectiveUid, fallbackDirPath } from "../../../platform/socket-dir.ts";
import { isPlainStackName } from "../../connector-writes/iac-limits.ts";

/**
 * The folders no approved Terraform directory may overlap (is, contain or sit inside): Nimbus's data,
 * config and sandbox directories, the extensions directory, the WHOLE cache root the sandbox and the
 * iac root live under, the temp directory Nimbus uses (`$TMP/nimbus`), the iac root itself, on
 * Linux the runtime directory (`XDG_RUNTIME_DIR`, which holds the gateway's socket) and, on Linux
 * and macOS, the private socket folder that holds it when no runtime folder is set (IPC secrets S5,
 * `<tmpdir>/nimbus-<euid>`).
 */
export function iacProtectedRootsFor(
  paths: Pick<PlatformPaths, "dataDir" | "configDir" | "sandboxDir" | "extensionsDir" | "tempDir">,
  platform: NodeJS.Platform,
  runtimeDir: string | undefined,
): readonly string[] {
  return [
    paths.dataDir,
    paths.configDir,
    paths.sandboxDir,
    paths.extensionsDir,
    paths.tempDir,
    dirname(paths.sandboxDir),
    iacRootFor(paths),
    ...(platform === "linux" && runtimeDir !== undefined && runtimeDir !== "" ? [runtimeDir] : []),
    ...(platform === "linux" || platform === "darwin"
      ? [fallbackDirPath(platform, effectiveUid(), tmpdir())]
      : []),
  ];
}

/** `<cache>/iac-runs`, a sibling of the sandbox root: never `dataDir`, which holds the gateway's own state. */
export function iacRootFor(paths: Pick<PlatformPaths, "sandboxDir">): string {
  return join(dirname(paths.sandboxDir), "iac-runs");
}

const OUR_CHANGE_SET_ARN =
  /^arn:aws[a-z-]*:cloudformation:([a-z0-9-]+):\d{12}:changeSet\/nimbus-[0-9a-f]{64}-[0-9a-f]{12}\/[0-9a-f-]{36}$/;

/**
 * A discard may only name a change set this gateway could have created: a plain stack name, an ARN
 * whose name has the `nimbus-<template sha256>-<12 hex>` form the prepare step gives, in the region
 * this run's credential uses. Anything else (another region, someone else's change set) never
 * reaches a child, whoever asked.
 */
export function isOurChangeSet(args: Record<string, unknown>, region: string): boolean {
  const id = args["changeSetId"];
  if (region === "" || !isPlainStackName(args["stackName"]) || typeof id !== "string") return false;
  return OUR_CHANGE_SET_ARN.exec(id)?.[1] === region;
}

const HEX32 = /^[0-9a-f]{32}$/;
const PLAN_NAMES = new Set(["plan.tfplan", "destroy.tfplan", "refresh.tfplan"]);

/**
 * The approved run directory a plan file lives in, or `undefined` when it is not under ours.
 * `approvedRoot` is read only once the plan file itself resolved.
 */
export function approvedRunDirOf(
  planFile: unknown,
  approvedRoot: () => string,
): string | undefined {
  if (typeof planFile !== "string") return undefined;
  let real: string;
  try {
    real = realpathSync.native(planFile);
  } catch {
    return undefined;
  }
  const root = approvedRoot();
  const rel = relative(root, real).split(sep);
  // <runId>/<planId>/<plan|destroy|refresh>.tfplan, and nothing else.
  if (rel.length !== 3 || rel.some((s) => s === "" || s === "..")) return undefined;
  const [runId, planId, name] = rel as [string, string, string];
  if (!HEX32.test(planId) || !HEX32.test(runId) || !PLAN_NAMES.has(name)) return undefined;
  return join(root, runId);
}
