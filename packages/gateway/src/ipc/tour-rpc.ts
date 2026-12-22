import type { Database } from "bun:sqlite";
import platformPath from "node:path";
import type { GitRunner } from "../agents/_lib/self-person.ts";
import { resolveSelfPerson } from "../agents/_lib/self-person.ts";
import { buildTourPlan } from "../agents/_lib/tour-plan.ts";
import {
  isWithin,
  type PathApi,
  parseTourRoot,
  scopeRoots,
  TOUR_ROOT_NOT_CONFIGURED,
  TourRootInvalidError,
  type TourScope,
} from "../agents/_lib/tour-scope.ts";
import type { TourSelectorCtx } from "../agents/_lib/tour-selectors.ts";
import {
  TOUR_STEPS_DEFAULT,
  TOUR_STEPS_MAX,
  TOUR_STEPS_MIN,
  type TourPlan,
} from "../agents/_lib/tour-types.ts";
import { visibleAgentNames } from "../catalog/agent-visibility.ts";
import { loadNimbusFilesystemRootsFromConfigDir } from "../config/filesystem-toml.ts";
import { getLayeredConfig } from "../config/layered-config.ts";
import {
  loadNimbusDecisionsFromConfigDir,
  loadNimbusUserFromConfigDir,
} from "../config/nimbus-toml.ts";
import { ownershipRoots } from "../ownership/ownership-target.ts";
import { sourceMappingFor } from "../sources/source-mapping.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";

export class TourRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
    readonly rpcData?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TourRpcError";
  }
}

export type TourRpcContext = {
  readonly db: Database;
  readonly configDir: string | undefined;
  readonly demo: boolean;
  readonly nowMs: () => number;
  /** Injected in tests so no `git` subprocess runs and the real machine's config cannot leak into
   *  a fixture's expectations; production passes nothing. */
  readonly runGit?: GitRunner;
};

/** `root` absent = the whole index; present, it must be an absolute path (`parseTourRoot`). */
function requireRoot(params: unknown, p: PathApi): string | undefined {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return undefined;
  try {
    return parseTourRoot((params as Record<string, unknown>)["root"], p);
  } catch (e) {
    if (e instanceof TourRootInvalidError) throw new TourRpcError(-32602, e.message);
    throw e;
  }
}

/**
 * Narrows the selector context to `root`. Refuses — rather than returning a plan whose two
 * folder steps silently skip — when the folder lies outside every configured root, so the caller
 * can say so and offer the whole-index tour instead.
 */
function applyScope(sc: TourSelectorCtx, root: string, p: PathApi): TourSelectorCtx {
  const whyRoots = scopeRoots(sc.fsRoots, root, p);
  const owned = scopeRoots(sc.ownershipRoots, root, p).map((s) => s.root);
  if (whyRoots.length === 0 && owned.length === 0) {
    throw new TourRpcError(-32602, "tour.plan: root is not inside a configured root", {
      code: TOUR_ROOT_NOT_CONFIGURED,
    });
  }
  const scope: TourScope = {
    root,
    whyRoots,
    within: (absPath) => isWithin(root, absPath, p),
    caseFold: p.sep === "\\",
  };
  return { ...sc, ownershipRoots: owned, scope };
}

/** Defaults to {@link TOUR_STEPS_DEFAULT} when absent; refuses (never clamps) outside 1..6. */
function requireSteps(params: unknown): number {
  const obj =
    params !== null && typeof params === "object" && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  const raw = obj["steps"];
  if (raw === undefined) return TOUR_STEPS_DEFAULT;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < TOUR_STEPS_MIN ||
    raw > TOUR_STEPS_MAX
  ) {
    throw new TourRpcError(-32602, "tour.plan: steps must be an integer in 1..6");
  }
  return raw;
}

/**
 * Reads `nimbus.toml` fresh on every call — mirroring `handleStandup`/`handleDecisions`/`whyRoots`
 * in `ipc/agents-rpc.ts` — so a `[user]`/`[decisions]`/`[[filesystem.roots]]` edit applies without
 * a gateway restart, and delegates identity resolution to the SAME loader + fields `handleStandup`
 * uses, so `nimbus wow` and `nimbus standup` cannot disagree about who "me" is.
 *
 * Deliberately narrower than `resolveSelfPerson` itself supports: `handleStandup`
 * (`ipc/agents-rpc.ts`) never obtains or passes an OS username to `emitStandupBrief`, so
 * `nimbus standup`'s OS-username resolution tier never fires in production even though the
 * primitive has one. `tour.plan` must never offer a `standup` step that then refuses when the
 * owner actually runs it, so its notion of "me" has to be the SAME (narrower) one — passing
 * `osUsername` here would let `tour.plan` resolve a person `nimbus standup` cannot. If
 * `handleStandup` ever starts passing an OS username, this site must change with it.
 */
export function buildSelectorCtx(ctx: TourRpcContext): TourSelectorCtx {
  const { configDir } = ctx;
  const fsRoots =
    configDir === undefined
      ? []
      : loadNimbusFilesystemRootsFromConfigDir(configDir).map((r) => r.path);
  const roots = configDir === undefined ? [] : ownershipRoots(configDir);
  // `NimbusDecisionsToml.minConfidence` is a non-optional `number` (0.3 default), so `?? 0` on
  // the configured value could never fire — and disagreed with `handleDecisions`' own default
  // (`ipc/agents-rpc.ts`) if it somehow had. The `configDir === undefined` arm here already
  // matches what `handleDecisions` effectively does in that case: `decisionsMinConfidenceDefault`
  // returns `undefined`, `defaultMinConfidence` is omitted from the options object entirely, and
  // `agents/decisions.ts`'s `input.minConfidence ?? ctx.defaultMinConfidence ?? 0` falls back to
  // the same literal `0`.
  const decisionsMinConfidence =
    configDir === undefined ? 0 : loadNimbusDecisionsFromConfigDir(configDir).minConfidence;
  const mePersonId =
    configDir === undefined ? undefined : loadNimbusUserFromConfigDir(configDir).mePersonId;
  return {
    db: ctx.db,
    nowMs: ctx.nowMs(),
    fsRoots,
    ownershipRoots: roots,
    decisionsMinConfidence,
    mapping: sourceMappingFor(configDir),
    // MUST NOT throw — `resolveSelfPerson` doesn't today, but the contract belongs here rather
    // than resting on that staying true.
    resolveSelf: async () => {
      try {
        const resolution = await resolveSelfPerson(ctx.db, {
          ...(mePersonId === undefined ? {} : { override: mePersonId }),
          ...(ctx.runGit === undefined ? {} : { runGit: ctx.runGit }),
        });
        return resolution.personId;
      } catch {
        return null;
      }
    },
  };
}

async function handleTourPlan(params: unknown, ctx: TourRpcContext): Promise<TourPlan> {
  const steps = requireSteps(params);
  const root = requireRoot(params, platformPath);
  const base = buildSelectorCtx(ctx);
  const selectorCtx = root === undefined ? base : applyScope(base, root, platformPath);
  const plan =
    ctx.configDir === undefined
      ? await buildTourPlan(selectorCtx, { steps, demo: ctx.demo })
      : await buildTourPlan(selectorCtx, {
          steps,
          demo: ctx.demo,
          visible: (() => {
            const v = visibleAgentNames(getLayeredConfig(ctx.configDir).snapshot());
            return { set: v.visible, basis: v.basis, userHidden: v.userHidden };
          })(),
        });
  return root === undefined ? plan : { ...plan, root };
}

export async function dispatchTourRpc(
  method: string,
  params: unknown,
  ctx: TourRpcContext,
): Promise<RpcMissOrHit> {
  return dispatchByMethod(method, params, ctx, { "tour.plan": handleTourPlan });
}
