import { isAbsolute } from "node:path";

import type { ServerSpec } from "../connectors/lazy-mesh/slot.ts";
import {
  DEFAULT_RUNTIME_LAYOUT,
  type RuntimeLayout,
  selfSpawn,
} from "../platform/runtime-layout.ts";
import {
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_LABEL_ENV,
  HANDSHAKE_REASON_FILE_ENV,
} from "../platform/sandbox/sandbox-policy.ts";

/*
 * DEPENDENCY-FREE on purpose (beyond the runtime layout and the sandbox policy's key names), like
 * `extension-launch-command.ts`: the eval spec builder imports this, and the eval role's module
 * graph must reach no db/, vault/, ipc/ or egress/ module (I49). The `ServerSpec` import is
 * type-only and erased.
 */

// The keys live beside the sandbox wrapper's own, so `sandbox-policy.ts` value-imports nothing from
// extensions/; the role's process (`handshake/handshake-process.ts`) imports them from here.
export { HANDSHAKE_DECLARED_ENV, HANDSHAKE_LABEL_ENV, HANDSHAKE_REASON_FILE_ENV };

const HANDSHAKE_KEYS: ReadonlySet<string> = new Set([
  HANDSHAKE_DECLARED_ENV,
  HANDSHAKE_REASON_FILE_ENV,
  HANDSHAKE_LABEL_ENV,
]);

/**
 * Wrap a spec in the `__nimbus-handshake` self-role, which sits between the MCP client and the
 * spec it is given (the sandbox wrapper's) and checks the extension's declared contract versions
 * on the first exchange. The inner command and args travel verbatim after the sentinel; the inner
 * env is kept and the three keys above are added. All three are wrapper-only
 * (`sandbox-policy.ts`): the role deletes them before it spawns the inner spec, and the sandbox
 * wrapper strips them again if one got past. D33(d) confines `selfSpawn("handshake")` to this
 * module and this function to the two spec builders (`extension-runtime.ts`, `eval/eval-spawn-spec.ts`).
 */
export function wrapHandshakeSpec(
  spec: ServerSpec,
  opts: {
    readonly declared: readonly string[];
    readonly label: string;
    readonly reasonFile?: string;
  },
  layout: RuntimeLayout = DEFAULT_RUNTIME_LAYOUT,
): ServerSpec {
  // The role writes the reason where it is told; a relative path would resolve against the child's
  // working directory (the per-spawn stage), not where the gateway reads it back.
  if (opts.reasonFile !== undefined && !isAbsolute(opts.reasonFile)) {
    throw new Error("wrapHandshakeSpec: reasonFile must be an absolute path");
  }
  const { command, args } = selfSpawn("handshake", [spec.command, ...spec.args], layout);
  // The three keys are this function's alone: an inner value of one (a stale reason path) is
  // dropped rather than passed on, so "no reasonFile" means the role sees no reason key at all.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.env)) {
    if (!HANDSHAKE_KEYS.has(key)) env[key] = value;
  }
  env[HANDSHAKE_DECLARED_ENV] = JSON.stringify(opts.declared);
  env[HANDSHAKE_LABEL_ENV] = opts.label;
  if (opts.reasonFile !== undefined) env[HANDSHAKE_REASON_FILE_ENV] = opts.reasonFile;
  return { command, args, env };
}
