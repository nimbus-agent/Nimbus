/**
 * The deps-update upstream read's executor (Phase 12 slice 7, invariant I66, static D53), and the GitHub-base check
 * the reader refuses on. Built ONCE by `gateway-main.ts` (which owns the connector dispatcher and the egress sink) and
 * bound into the platform's late-bound slot (`platform/deps-read-executor-slot.ts`), only on a gateway that is not
 * demo-rooted (I41); unbound, the reader makes no call.
 *
 * The executor is the read-only shape of `buildIacDriftExecutor`: the shared construction (`newExecutorOnChannel`)
 * on the never-asked consent channel (every approval request is denied without asking anyone), NO delegation (I20),
 * no before-state runner, no standing rules, no client id. The deps read type is not HITL-required, so the gate
 * records it `not_required` and writes its audit row and its I29 egress row before the dispatch; an org policy that
 * requires approval for it makes the read fail closed, because nobody is asked.
 */
import { readConnectorSecret } from "../connectors/connector-vault.ts";
import { resolveGithubBase } from "../connectors/github-api-base.ts";
import type { NimbusVault } from "../vault/index.ts";
import type { ToolExecutor } from "./executor.ts";
import { type ExecutorBuildParams, NEVER_ASKED_CONSENT, newExecutorOnChannel } from "./run-ask.ts";

/** What the deps read executor is built from: the shared arguments, with no client and no consent. */
export type DepsReadExecutorParams = Omit<ExecutorBuildParams, "clientId" | "consentCoordinator">;

/** The slot's value: the read-only executor and the GitHub-base check, built together. */
export interface DepsReadHandle {
  readonly executor: Pick<ToolExecutor, "execute">;
  /** True only when the Vault names no `github.api_base` (github.com); false for GHES, an invalid base or a read error. */
  readonly githubIsDotcom: () => Promise<boolean>;
}

/** The ONE deps read executor: never-asked consent, no delegation, no extras. */
export function buildDepsReadExecutor(p: DepsReadExecutorParams): ToolExecutor {
  return newExecutorOnChannel(p, NEVER_ASKED_CONSENT, undefined, {}, p.localIndex);
}

/** Reads `github.api_base` on every call (the owner may change it); fails closed to false. */
export function githubIsDotcomFromVault(vault: NimbusVault): () => Promise<boolean> {
  return async () => {
    try {
      const raw = await readConnectorSecret(vault, "github", "api_base");
      const base = resolveGithubBase(raw);
      return base.ok && base.host === null;
    } catch {
      return false;
    }
  };
}

/** The handle `gateway-main.ts` binds: {@link buildDepsReadExecutor} and {@link githubIsDotcomFromVault}. */
export function buildDepsReadHandle(
  p: DepsReadExecutorParams & { readonly vault: NimbusVault },
): DepsReadHandle {
  return { executor: buildDepsReadExecutor(p), githubIsDotcom: githubIsDotcomFromVault(p.vault) };
}
