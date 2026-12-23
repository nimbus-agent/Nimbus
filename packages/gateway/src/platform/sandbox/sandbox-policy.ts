import { parseNetworkEntry, type SandboxPermissions } from "@nimbus-dev/registry-format";
import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { SIDECAR_DIR_ENV } from "../sidecar-dirs.ts";
import { isValidWildcardHost } from "./net-wildcard-hosts.ts";

/**
 * What a sandbox runner needs to know to confine a process.
 *
 * Deliberately NOT an `ExtensionManifest`: the runners only ever read `.permissions` and `.id`,
 * and a one-shot execution has no manifest to offer. Keeping the input this narrow is what lets
 * a per-execution capability set reach the same three runners a connector uses.
 */
export interface SandboxPolicy {
  /** Naming key. The Windows AppContainer profile name derives from it; Linux/macOS ignore it. */
  readonly id: string;
  readonly permissions: SandboxPermissions;
  /**
   * One-shot executions only. Still NOT enforced by any runner, and still not an OS-level limit —
   * but the execution surface this field was reserved for now exists: `exec/exec-run.ts`
   * (`runConfined`) enforces the budget itself, killing the child on expiry (SIGTERM, escalating to
   * SIGKILL). A connector spawn ignores this field entirely.
   *
   * So a set value is a guarantee ONLY for a caller that routes through `runConfined`. Handing a
   * policy carrying `limits` to a runner directly still bounds nothing. Moving enforcement down to
   * the Windows Job Object the helper already assigns remains available as later hardening.
   */
  readonly limits?: { readonly wallClockMs?: number };
  /**
   * The `permissions.network` entries the OWNER typed (a stored connector URL, a `--net`), the only
   * ones a runner may let resolve to a private or loopback address. Set only by gateway code from
   * the owner's settings, never read from a manifest file.
   */
  readonly ownerConfiguredNetwork?: readonly string[];
  /**
   * True when the policy came from a first-party manifest (`manifestForFirstParty`). Selects the
   * first-party column of the address rules. Set only by gateway code, never read from a manifest
   * file.
   */
  readonly firstPartyPolicy?: boolean;
  /**
   * Wildcard host patterns a first-party connector may reach, from the table in
   * `first-party-manifests.ts`. Only the Linux runner reads them. Set only by gateway code,
   * never read from a manifest file.
   */
  readonly firstPartyWildcardHosts?: readonly string[];
  /**
   * Write paths the gateway canonicalised when it decided the grant (`ExtensionManifest`'s field of
   * the same name). Each must also be in `permissions.filesystem.write`. Set only by gateway code.
   */
  readonly canonicalWritePaths?: readonly string[];
  /**
   * Write paths the gateway declared single regular files (`ExtensionManifest`'s field of the same
   * name). Each must also be in `permissions.filesystem.write`. Set only by gateway code.
   */
  readonly canonicalWriteFiles?: readonly string[];
  /**
   * Write paths the gateway declared DIRECTORIES the child may write beneath (`ExtensionManifest`'s
   * field of the same name; a user MCP server's owner-approved write grant, I15). Each must also be
   * in `permissions.filesystem.write` and in `canonicalWritePaths`, and never in
   * `canonicalWriteFiles`. The sandbox wrapper refuses the spawn unless each is, right now, a real
   * directory that is not a link and whose tree passes `scanWriteDir`. Set only by gateway code.
   */
  readonly canonicalWriteDirs?: readonly string[];
  /**
   * True for a spawn of one of the iac connector's per-run profiles (D2, OR-D2-5). On Linux its
   * seccomp program answers `pidfd_send_signal` with ENOSYS instead of killing (Terraform's Go
   * runtime probes it); on Windows the wrapper releases the spawn's grants when the child exits (the
   * profile id is new on every run). Set ONLY by `wrapIacServerSpec`; `policyFromManifest` never
   * emits it, so no manifest, `ServerSpec` or caller can turn it on.
   */
  readonly iacProfile?: boolean;
}

/** The single manifest -> policy derivation. `wrapServerSpec` is its only production caller. */
export function policyFromManifest(manifest: ExtensionManifest): SandboxPolicy {
  return {
    id: manifest.id,
    permissions: manifest.permissions,
    ...(manifest.ownerConfiguredNetwork === undefined
      ? {}
      : { ownerConfiguredNetwork: manifest.ownerConfiguredNetwork }),
    ...(manifest.firstPartyPolicy === true ? { firstPartyPolicy: true } : {}),
    ...(manifest.firstPartyWildcardHosts === undefined
      ? {}
      : { firstPartyWildcardHosts: manifest.firstPartyWildcardHosts }),
    ...(manifest.canonicalWritePaths === undefined
      ? {}
      : { canonicalWritePaths: manifest.canonicalWritePaths }),
    ...(manifest.canonicalWriteFiles === undefined
      ? {}
      : { canonicalWriteFiles: manifest.canonicalWriteFiles }),
    ...(manifest.canonicalWriteDirs === undefined
      ? {}
      : { canonicalWriteDirs: manifest.canonicalWriteDirs }),
  };
}

/** What `writeFileDrift` needs of an `lstat`. */
export interface FileKind {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly nlink: number;
}

/**
 * The first `canonicalWriteFiles` entry that is not granted write, or is not, right now, a single
 * regular file (it is missing, a folder, a link, or has a second name), or `undefined`. The sandbox
 * wrapper refuses the spawn on one: a folder or link swapped in at a declared file's path between
 * the gateway's preparation and this spawn would otherwise receive the grant (Linux would bind the
 * folder read-write). Stated bound: a swap after this check and before the runner applies the grant
 * is not seen here (the Windows helper re-checks; macOS grants only `file-write-data` on the path).
 */
export function writeFileDrift(
  policy: SandboxPolicy,
  lstat: (p: string) => FileKind,
): string | undefined {
  const write = new Set(policy.permissions.filesystem.write);
  for (const p of policy.canonicalWriteFiles ?? []) {
    if (!write.has(p)) return p;
    try {
      const st = lstat(p);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return p;
    } catch {
      return p;
    }
  }
  return undefined;
}

/** What `writeDirDrift` needs of an `lstat`. */
export interface DirKind {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/**
 * The first `canonicalWriteDirs` entry that is not granted write, is not also a canonicalised write
 * path, is also declared a single file, or is not, right now, a real directory (it is missing, a
 * file, or a link, junction or other reparse point AT the path), or `undefined`. The sandbox wrapper
 * refuses the spawn on one: a link swapped in at a declared directory's path between the gateway's
 * preparation and this spawn would otherwise hand the grant to the link's target. `lstat` never
 * follows the path, so a link to a directory is refused. Stated bound: a swap after this check and
 * before the runner applies the grant is not seen here (the Windows helper re-checks the directory).
 */
export function writeDirDrift(
  policy: SandboxPolicy,
  lstat: (p: string) => DirKind,
): string | undefined {
  const dirs = policy.canonicalWriteDirs ?? [];
  if (dirs.length === 0) return undefined;
  const write = new Set(policy.permissions.filesystem.write);
  const canonical = new Set(policy.canonicalWritePaths ?? []);
  const files = new Set(policy.canonicalWriteFiles ?? []);
  for (const p of dirs) {
    if (!write.has(p) || !canonical.has(p) || files.has(p)) return p;
    try {
      const st = lstat(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return p;
    } catch {
      return p;
    }
  }
  return undefined;
}

/**
 * The first `canonicalWritePaths` entry that is not granted write, or that no longer canonicalises
 * to itself, or `undefined`. The sandbox wrapper refuses the spawn on one: the gateway canonicalised
 * these paths when it decided the grant, so a different answer now means a link was swapped in (a
 * vault replaced by a junction or symlink to somewhere else) between that decision and this spawn.
 * A path that no longer resolves canonicalises to itself; the runner then fails on it.
 */
export function canonicalWriteDrift(
  policy: SandboxPolicy,
  canonical: (p: string) => string,
): string | undefined {
  const write = new Set(policy.permissions.filesystem.write);
  for (const p of policy.canonicalWritePaths ?? []) {
    if (!write.has(p) || canonical(p) !== p) return p;
  }
  return undefined;
}

/**
 * The wrapper wire: `wrapServerSpec` writes these two variables, `runSandboxWrapper` reads them.
 *
 * ONE definition each, because a producer and a consumer that separately hardcode the same string
 * literal are two copies that can drift, and the drift is invisible in the direction that matters:
 * the producer keeps setting a variable nobody reads, and the wrapper fails closed with
 * "<name> not set", which reads as a misconfigured environment rather than as a broken build.
 * The integration suite hand-sets these too, so nothing else in the tree asserts the two sides
 * agree — only sharing the constant does.
 */
export const SANDBOX_POLICY_ENV = "NIMBUS_SANDBOX_POLICY_JSON";
export const SANDBOX_CWD_ENV = "NIMBUS_SANDBOX_CWD";

/**
 * What the Linux wrapper needs from the gateway's environment and a child never gets. The allowlist
 * in `extensionProcessEnv` (I1) rightly drops all three, and that dropped the helper override: a
 * gateway that saw a helper reported per-host, while its wrapper found none and gave the child the
 * whole internet. `NIMBUS_SIDECAR_DIR` is the same bug class: `resolveHelperPath` looks there before
 * the executable's own folder, so a helper found only through it must be found by the wrapper too.
 * The wrapper strips them from the child's environment. The helper override is not forwarded on
 * Windows, where `win32.ts` reads the same override and its e2e tests rely on a helper copied beside
 * the runtime instead; `NIMBUS_SIDECAR_DIR` is (`WIN32_WRAPPER_ONLY_ENV`).
 */
const LINUX_WRAPPER_ONLY_ENV = [
  "NIMBUS_SANDBOX_HELPER_PATH",
  SIDECAR_DIR_ENV,
  "XDG_RUNTIME_DIR",
] as const;

/**
 * The observation channel (`network-observation-writer.ts`): where the wrapper writes what its
 * child's network did, and the `{ extensionId, version }` each file is attributed to. The gateway
 * sets both at spawn; the wrapper reads them and strips them from the child on EVERY OS, so a child
 * never learns where its own evidence goes. `sandboxWrapperOnlyEnv` never emits them: it forwards
 * the gateway's own environment to the wrapper, and these are set per spawn instead.
 */
export const SANDBOX_OBSERVATION_FILE_ENV = "NIMBUS_SANDBOX_OBSERVATION_PREFIX";
export const SANDBOX_OBSERVATION_LABEL_ENV = "NIMBUS_SANDBOX_OBSERVATION_LABEL";

/**
 * The `__nimbus-handshake` role's keys (`extensions/handshake-spec.ts` re-exports them): the declared
 * contract versions as a JSON array, the absolute path the role writes a refusal reason to, and the
 * label its refusal line names (a plain string: the extension id for a run, `eval.<serviceId>` for an
 * eval). Defined here so this module value-imports nothing from
 * extensions/. The `NIMBUS_` prefix is reserved against manifest credential env names.
 */
export const HANDSHAKE_DECLARED_ENV = "NIMBUS_HANDSHAKE_DECLARED";
export const HANDSHAKE_REASON_FILE_ENV = "NIMBUS_HANDSHAKE_REASON_FILE";
export const HANDSHAKE_LABEL_ENV = "NIMBUS_HANDSHAKE_LABEL";

/**
 * Names the descriptor `nimbus start` hands a sealed vault's passphrase over on (I71). The gateway
 * takes it out of its environment before it starts anything (`vault/sealed-file/passphrase-source.ts`);
 * it is listed here so one that got past still reaches no confined child.
 */
export const PASSPHRASE_FD_ENV = "NIMBUS_VAULT_PASSPHRASE_FD";

/**
 * Every key the wrapper strips from its child's environment, on every OS. The three handshake keys
 * (`extensions/handshake-spec.ts`) are the `__nimbus-handshake` role's, which deletes them before it
 * spawns this wrapper; they are here so one that got past still never reaches the extension.
 */
const WRAPPER_ONLY_ENV: ReadonlySet<string> = new Set<string>([
  ...LINUX_WRAPPER_ONLY_ENV,
  SANDBOX_OBSERVATION_FILE_ENV,
  SANDBOX_OBSERVATION_LABEL_ENV,
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_REASON_FILE_ENV,
  HANDSHAKE_LABEL_ENV,
  PASSPHRASE_FD_ENV,
]);

/** Whether a child under this policy has any network to reach. Wildcards alone count. */
export function declaresNetwork(policy: SandboxPolicy): boolean {
  return policy.permissions.network.length > 0 || (policy.firstPartyWildcardHosts?.length ?? 0) > 0;
}

/**
 * The distinct TCP ports a network list declares, ascending: the whole of what the macOS profile
 * enforces (`darwin.ts`), and what a macOS consent prompt has to name. A bare host is 443. An entry
 * whose port is not an integer in 1..65535 contributes nothing, so it opens nothing.
 */
export function declaredNetworkPorts(network: readonly string[]): number[] {
  const ports = new Set<number>();
  for (const entry of network) {
    const { port } = parseNetworkEntry(entry);
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** True for a key the wrapper keeps from its child. It reads no platform: the same on every OS. */
export function isSandboxWrapperOnlyEnv(key: string): boolean {
  return WRAPPER_ONLY_ENV.has(key);
}

/**
 * What the Windows wrapper needs from the gateway's environment: `NIMBUS_SIDECAR_DIR`, which
 * `win32.ts` `helperPath` reads before the executable's own folder. The Windows helper confines
 * EVERY spawn (AppContainer), not only a networked one, so it goes to every wrapper; without it a
 * gateway that found the helper there would hand its wrapper none, and the wrapper refuses to spawn.
 * The helper override stays out (see `LINUX_WRAPPER_ONLY_ENV`).
 */
const WIN32_WRAPPER_ONLY_ENV = [SIDECAR_DIR_ENV] as const;

/**
 * The gateway's own values of the wrapper-only keys this platform's wrapper reads, set and
 * non-empty. `network` is whether the child declares any: the Linux helper serves only networked
 * children, so a no-network Linux spawn gets nothing; the Windows helper serves every child.
 */
export function sandboxWrapperOnlyEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  network = true,
): Record<string, string> {
  let keys: readonly string[] = [];
  if (platform === "linux" && network) keys = LINUX_WRAPPER_ONLY_ENV;
  else if (platform === "win32") keys = WIN32_WRAPPER_ONLY_ENV;
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined && value !== "") out[key] = value;
  }
  return out;
}

function strings(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || v.some((e) => typeof e !== "string")) {
    throw new TypeError(`${what} must be an array of strings`);
  }
  return v as string[];
}

function wildcardPatterns(v: unknown): string[] {
  const patterns = strings(v, "policy.firstPartyWildcardHosts");
  const bad = patterns.find((p) => !isValidWildcardHost(p));
  if (bad !== undefined) {
    throw new TypeError("policy.firstPartyWildcardHosts holds a pattern that is not valid");
  }
  return patterns;
}

function booleanField(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") {
    throw new TypeError(`${what} must be a boolean`);
  }
  return v;
}

/**
 * Parse the {@link SANDBOX_POLICY_ENV} payload into a policy, validating its runtime shape.
 *
 * `JSON.parse(...) as SandboxPolicy` was a lie the compiler could not catch: the value crosses a
 * process boundary, so it is `unknown` (non-negotiable 7) no matter who set it. The practical
 * failure it prevents is not a widened sandbox — a missing `permissions.network` made the runner
 * throw a raw `TypeError` deep inside `decideNetworkMode`, which is fail-closed but reports the
 * wrong thing. Validating here turns that into the wrapper's own named error, at the boundary
 * where the bad value actually entered.
 *
 * Only what a runner reads is validated, and every runner reads all of it: `id` (the Windows
 * profile name), `permissions.network` (the network mode) and both filesystem arrays (the bind /
 * ACL sets). `limits` is optional and enforced by nobody, so it is carried through unchecked.
 */
export function parseSandboxPolicy(json: string): SandboxPolicy {
  const raw: unknown = JSON.parse(json);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("policy must be an object");
  }
  const o = raw as Record<string, unknown>;
  if (typeof o["id"] !== "string" || o["id"] === "") {
    throw new TypeError("policy.id must be a non-empty string");
  }
  const perms = o["permissions"];
  if (typeof perms !== "object" || perms === null || Array.isArray(perms)) {
    throw new TypeError("policy.permissions must be an object");
  }
  const p = perms as Record<string, unknown>;
  const fs = p["filesystem"];
  if (typeof fs !== "object" || fs === null || Array.isArray(fs)) {
    throw new TypeError("policy.permissions.filesystem must be an object");
  }
  const f = fs as Record<string, unknown>;
  return {
    id: o["id"],
    permissions: {
      network: strings(p["network"], "policy.permissions.network"),
      filesystem: {
        read: strings(f["read"], "policy.permissions.filesystem.read"),
        write: strings(f["write"], "policy.permissions.filesystem.write"),
      },
    },
    ...(typeof o["limits"] === "object" && o["limits"] !== null
      ? { limits: o["limits"] as NonNullable<SandboxPolicy["limits"]> }
      : {}),
    ...(o["ownerConfiguredNetwork"] === undefined
      ? {}
      : {
          ownerConfiguredNetwork: strings(
            o["ownerConfiguredNetwork"],
            "policy.ownerConfiguredNetwork",
          ),
        }),
    ...(o["firstPartyPolicy"] === undefined
      ? {}
      : { firstPartyPolicy: booleanField(o["firstPartyPolicy"], "policy.firstPartyPolicy") }),
    ...(o["firstPartyWildcardHosts"] === undefined
      ? {}
      : { firstPartyWildcardHosts: wildcardPatterns(o["firstPartyWildcardHosts"]) }),
    ...(o["canonicalWritePaths"] === undefined
      ? {}
      : { canonicalWritePaths: strings(o["canonicalWritePaths"], "policy.canonicalWritePaths") }),
    ...(o["canonicalWriteFiles"] === undefined
      ? {}
      : { canonicalWriteFiles: strings(o["canonicalWriteFiles"], "policy.canonicalWriteFiles") }),
    ...(o["canonicalWriteDirs"] === undefined
      ? {}
      : { canonicalWriteDirs: strings(o["canonicalWriteDirs"], "policy.canonicalWriteDirs") }),
    ...(o["iacProfile"] === undefined
      ? {}
      : { iacProfile: booleanField(o["iacProfile"], "policy.iacProfile") }),
  };
}
