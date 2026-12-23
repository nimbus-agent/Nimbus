// packages/gateway/src/agents/_lib/agent-synthesis-runner.ts

import type { Database } from "bun:sqlite";
import {
  DEFAULT_NIMBUS_AGENTS_TOML,
  loadNimbusAgentsFromConfigDir,
} from "../../config/nimbus-toml.ts";
import { resolvePersona } from "../../config/persona.ts";
import {
  buildSynthesisRunner,
  type SynthesisRouter,
  type SynthesisRunner,
} from "./synthesis-llm.ts";

const AGENTS_METHOD_PREFIX = "agents.";

/**
 * `"agents.why"` → `"why"`. The `briefKind` `buildSynthesisRunner` ledgers under — it passes
 * `agents.<briefKind>.synthesis` to `generateMarkdown` as the `egressMethod` naming the row
 * `egress/model-egress.ts` appends. Falls back to the method
 * verbatim for a caller that (incorrectly) hands in an unprefixed name, rather than throwing —
 * this is a labeling detail, not a security boundary.
 */
export function briefKindForMethod(method: string): string {
  return method.startsWith(AGENTS_METHOD_PREFIX)
    ? method.slice(AGENTS_METHOD_PREFIX.length)
    : method;
}

/**
 * Briefs whose synthesis step never reaches a remote model, whatever `[agents].synthesis` says.
 * `agents.security` is a ranked map of the owner's exploitable weaknesses, and the synthesis prompt
 * carries the whole brief (every finding, package, repository and owner). That is exfiltration-class
 * data, the reason the method is also kept off every external surface and refused over LAN, so an
 * `allow-remote` setting made for other briefs must not send it off the machine. The mode is only
 * ever narrowed here: `"off"` stays off.
 */
export const LOCAL_ONLY_SYNTHESIS_METHODS: ReadonlySet<string> = new Set([
  "agents.security",
  // The handlers of these two pass no runner at all; they are here so that one added by mistake could not be a remote
  // one (I70, I71).
  "agents.supplyChain",
  "agents.accessReview",
  "agents.posture",
  // Phase 12 Wave 3 (I72): it is about colleagues' sign-ins.
  "agents.securityIncident",
  // Owner ruling U0 (2026-12-15): the deps-update verdict is written by a local model only. Its brief names the
  // owner's dependencies, the files that import them, open findings and incidents, so no remote model sees it.
  "agents.depsUpdate",
]);

export type AgentSynthesisRunnerDeps = {
  /** `nimbus.toml`'s directory. `undefined` falls back to `DEFAULT_NIMBUS_AGENTS_TOML` (synthesis: "local"). */
  readonly configDir: string | undefined;
  readonly db: Database;
  /**
   * `undefined` when no LLM registry is wired (embedded/test callers, or a gateway boot with no
   * providers registered) — the runner is skipped entirely in that case, same as `[agents].synthesis
   * = "off"`. Production always supplies `LlmRegistry.llmRouter` here, which satisfies this
   * structurally (see `SynthesisRouter`'s doc comment).
   */
  readonly router: SynthesisRouter | undefined;
  /** The full RPC method, e.g. `"agents.why"` — both `tryDispatchAgentsRpc` and `resolveExternalAgentMethod` already produce this shape. */
  readonly method: string;
  /**
   * Narrows this one brief's synthesis exactly as `LOCAL_ONLY_SYNTHESIS_METHODS` does (`allow-remote`
   * becomes `local`; `off` stays off; never widens). The socket dispatcher sets it for an
   * `agents.excellence` brief whose security lane is filled (Phase 12 slice 9, X2).
   */
  readonly localOnly?: boolean;
  readonly now?: () => number;
};

/**
 * The SINGLE factory both production call sites use to build `AgentsRpcContext.runner`:
 * `ipc/server/dispatchers.ts`'s `tryDispatchAgentsRpc` (the socket path) and
 * `agent-runs/agent-http-invoke.ts`'s `buildAgentHttpInvoker` (the HTTP path). Both read the SAME
 * `[agents]` config (via `configDir`) and the SAME router (`LlmRegistry.llmRouter`), so an HTTP
 * brief and a socket brief for the same method+params are byte-identical UNDER EVERY SYNTHESIS
 * MODE by construction (the one exception is `localOnly`, which only the socket path sets, for an
 * excellence brief that carries the owner-only security lane and so differs anyway) — not because both callers happen to omit the field, which was the
 * pre-Task-6 state that left the whole synthesis feature unreachable in production.
 *
 * Returns `undefined` when there is no router to synthesize with, before ever consulting config —
 * `buildSynthesisRunner`'s own `"off"` branch handles the config-driven case once a router exists.
 */
export function buildAgentSynthesisRunner(
  deps: AgentSynthesisRunnerDeps,
): SynthesisRunner | undefined {
  if (deps.router === undefined) return undefined;
  // A2: BOTH reads go through the layered reader (packs, base `nimbus.toml`, then the active
  // profile file). A key set only in the base file applies, and the profile file overrides it key
  // by key — so `[agents] synthesis` set in a profile is honoured, and a profile that sets other
  // keys leaves the base file's `[agents]` values in force. See design § 5.1.
  const loaded =
    deps.configDir === undefined
      ? DEFAULT_NIMBUS_AGENTS_TOML
      : loadNimbusAgentsFromConfigDir(deps.configDir);
  const config =
    loaded.synthesis === "allow-remote" &&
    (deps.localOnly === true || LOCAL_ONLY_SYNTHESIS_METHODS.has(deps.method))
      ? { ...loaded, synthesis: "local" as const }
      : loaded;
  // No logger: this runs per brief, and warning on every brief would be noise. The single
  // warning site is the boot-time resolution in `platform/assemble.ts`.
  const persona = deps.configDir === undefined ? undefined : resolvePersona(deps.configDir);
  // There is no appender seam to override here any more, and that is the point: the `model` row
  // is appended by `wrapLedgeredProvider`, which `LlmRegistry.addRoute` already applied to the
  // provider behind `deps.router`. This factory therefore cannot substitute a fake appender on a
  // production path even by mistake — it never sees one (I29).
  const inner = buildSynthesisRunner({
    config,
    router: deps.router,
    db: deps.db,
    briefKind: briefKindForMethod(deps.method),
    now: deps.now ?? (() => Date.now()),
  });
  // `exactOptionalPropertyTypes` forbids assigning `persona: undefined` to an optional
  // property — it must be OMITTED, not set to `undefined`, to satisfy `SynthesisRunner`. The
  // conditional spread achieves that; the resulting runner is behaviourally identical to
  // `{ run, persona: undefined }` since every reader (`opts.runner?.persona`) treats a missing
  // property and an `undefined` one the same.
  return inner === undefined
    ? undefined
    : { run: inner.run, ...(persona === undefined ? {} : { persona }) };
}
