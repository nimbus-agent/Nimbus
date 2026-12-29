import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";
import { wrapLedgeredProvider } from "../egress/model-egress.ts";
import type { RouteAvailability } from "./route-availability.ts";
import { RouteAvailabilityProbe } from "./route-availability.ts";
import { makeRouteId } from "./route-id.ts";
import { LlmRouter, type LlmRouterConfig, type ProviderMeta } from "./router.ts";
import type { LlmModelInfo, LlmProvider, ModelRoute, PullProgressChunk } from "./types.ts";

export type LlmRegistryOptions = {
  config: LlmRouterConfig;
  /**
   * REQUIRED. `addRoute` passes it to `wrapLedgeredProvider`, the sole I29 `model`-class
   * appender, so a registry without one could put an unrecorded egress path in the route table.
   *
   * It was optional until 2026-08-28, purely as a test-ergonomics affordance — tests that only
   * exercise routing avoided standing up SQLite. There was never a product scenario without it:
   * `platform/assemble.ts` holds the ONLY non-test construction, inside
   * `buildLlmRegistryFromToml`, whose own `db` parameter is non-optional. The optionality bought
   * a runtime refusal in `addRoute` and three `this.db === undefined` early-returns; requiring it
   * turns the refusal into a COMPILE error and retires all four. See #1356.
   */
  db: Database;
};

/**
 * Optional discriminator for the providerId-keyed lifecycle calls (`pullModel`/`loadModel`/
 * `unloadModel`). Names the exact registered route — and therefore the exact daemon — the
 * operation must reach, for the case where one vendor id has several SERVERS behind it (two
 * Ollama daemons at different base URLs). Omitted, the vendor id must resolve unambiguously or
 * the call throws naming the candidates; see `resolveLifecycleProvider`.
 */
export type LlmLifecycleTarget = { routeId?: string };

/** One server that answers for models, reached through any one of its providers. */
type ModelServer = { readonly provider: LlmProvider; readonly routeIds: string[] };

/**
 * The parameter count a local route's provider reports for that route's OWN model — matched
 * exactly, or tag-tolerantly (`qwen3` matches `qwen3:8b`) — or `undefined` when it reports none.
 */
async function reportedParameterCount(route: ModelRoute): Promise<number | undefined> {
  try {
    const models = await route.provider.listModels();
    const match = models.find(
      (m) => m.modelName === route.modelName || m.modelName.startsWith(`${route.modelName}:`),
    );
    return match?.parameterCount;
  } catch {
    // Provider unreachable. Leaving meta empty keeps the documented fail-open.
    return undefined;
  }
}

/**
 * The models an AVAILABLE provider lists, each with whether it is in memory now when the provider
 * can say so. An unavailable or failing provider contributes none.
 */
async function listIfAvailable(provider: LlmProvider): Promise<LlmModelInfo[]> {
  try {
    if (!(await provider.isAvailable())) return [];
    const [models, inMemory] = await Promise.all([
      provider.listModels(),
      provider.loadedModels?.().catch(() => undefined),
    ]);
    if (inMemory === undefined) return models;
    return models.map((m) => ({ ...m, loaded: inMemory.includes(m.modelName) }));
  } catch {
    return []; // provider error — skip
  }
}

/** What the owner is told where a model's own server decides what it holds in memory. */
function cannotMove(providerId: string): Error {
  return new Error(
    `Nimbus cannot load or unload models of ${providerId}: their server decides what stays in memory.`,
  );
}

/** The provider's own availability answer, with a throw read as unavailable. */
async function availableOrFalse(provider: LlmProvider): Promise<boolean> {
  try {
    return await provider.isAvailable();
  } catch {
    return false;
  }
}

/**
 * `llm_task_defaults` (V20) is intentionally left in the schema and now has NEITHER a reader nor
 * a writer. `getDefault` went on 2026-08-29 as dead code; `setDefault` went with #1383, once
 * `llm.setDefault` was repointed at `[llm.tasks]` — the store the router actually reads. The
 * table survives only because migrations are append-only and forward-only; nothing consults it.
 *
 * Do not re-wire either accessor to "fix" that emptiness. Two sources of truth for one setting is
 * exactly what made the endpoint write-only in the first place: the UI wrote here, the router
 * read `[llm.tasks]`, and the control silently changed nothing for as long as it shipped.
 */
export class LlmRegistry {
  private readonly router: LlmRouter;
  private readonly db: Database;
  // Constructed here (not by LlmRouter) so the registry keeps its own reference to call
  // `invalidate()` on a successful pullModel — see pullModel below. No public accessor is
  // exposed on LlmRouter for this: that would recreate the reach-into-router-internals
  // shape Task 3 just deleted from this file.
  private readonly probe = new RouteAvailabilityProbe();
  /** Routes the gateway added by itself, which the owner's config never names. */
  private readonly unrequested = new Set<string>();

  constructor(opts: LlmRegistryOptions) {
    this.router = new LlmRouter(opts.config, this.probe);
    this.db = opts.db;
  }

  /**
   * Registers a route under an explicit model name, ledgered (I29).
   *
   * Wrapping happens HERE and not in `LlmRouter.registerRoute`, because
   * `refreshProviderMeta` below re-registers an ALREADY-WRAPPED provider through
   * `registerRoute` to update its meta -- wrapping there would wrap the wrapper and append
   * two rows per generate. Static rule D22(e) pins `registerRoute` to this file so no other
   * caller can enter the route table unwrapped.
   *
   * Calls `wrapLedgeredProvider` DIRECTLY. A private `ledgered()` helper sat here while `db`
   * was optional, to refuse a non-local provider it had no ledger for; with `db` required that
   * refusal is unreachable, and the helper's only other behaviour — returning a local provider
   * unchanged — is what the wrapper itself already does, and does as the authoritative
   * locality decision (I34). Two places reading `isLocal` for one question is exactly the
   * drift the invariant exists to prevent.
   */
  addRoute(provider: LlmProvider, modelName: string, meta?: ProviderMeta): void {
    this.router.registerRoute(
      wrapLedgeredProvider(this.db, provider, modelName),
      modelName,
      meta ?? {},
    );
  }

  /**
   * Like `addRoute`, for a route nobody asked for: it is used when its server answers, and
   * `llm.status` leaves it out while it does not.
   */
  addUnrequestedRoute(provider: LlmProvider, modelName: string): void {
    this.addRoute(provider, modelName);
    this.unrequested.add(makeRouteId(provider.providerId, modelName));
  }

  isUnrequested(routeId: string): boolean {
    return this.unrequested.has(routeId);
  }

  /** The owner named this route while the gateway runs, so `llm.status` always lists it from now on. */
  markRequested(routeId: string): void {
    this.unrequested.delete(routeId);
  }

  /**
   * Populate `parameterCount` for the local providers from what they report, so
   * `[llm] min_reasoning_params` can actually fire (F8).
   *
   * It could not. `addProvider` called `registerProvider(provider)` with no meta, the default `{}`
   * was stored, `parameterCount` was therefore always `undefined`, and `meetsCapabilityFloor`'s
   * `if (meta?.parameterCount === undefined) return true` fail-opened for every provider on the
   * only production wiring path. Red-proved in the audit: `min_reasoning_params = 7` against a
   * 3.2B model still routed reasoning to it, and `nimbus llm status` never reported
   * `local-below-reasoning-floor`.
   *
   * `OllamaProvider.parseOllamaModel` already parses `parameter_size: "3.2B"` correctly — it just
   * fed `listModels()` rather than the router.
   *
   * Best-effort by design, and the fail-open stays: a provider that is down cannot report a
   * parameter count, and refusing to route because the floor could not be EVALUATED would turn a
   * capability preference into an outage. The difference from before is that the floor now fires
   * whenever the information exists.
   */
  async refreshProviderMeta(modelName?: string): Promise<void> {
    // Iterates registered routes rather than a fixed ollama/llamacpp id pair, and
    // re-registers each matching route through `registerRoute(route.provider,
    // route.modelName, ...)` rather than the deprecated `registerProvider` shim.
    //
    // The shim derives the model name it registers under from `config.localModel` /
    // `config.remoteModel` — fine while every provider had exactly one config-derived
    // route, but once a route is registered with its OWN model name (`addRoute`, Task 9),
    // calling `registerProvider` here would re-register under `config.localModel` instead,
    // MINTING A SPURIOUS second route (`<provider>/<config.localModel>`) alongside the
    // real one on every refresh. Using `route.modelName` targets the exact existing route
    // every time, so re-registration only ever updates that route's meta.
    //
    // `modelName`, when supplied, is a FILTER — refresh only the route(s) whose own
    // `modelName` matches it — never a shared search target applied across every route. The
    // bug this guards against (Task 9 review, finding 1): the previous version searched
    // EVERY local route's provider listing for one caller-supplied `modelName` and stamped
    // whatever it found onto whichever route the loop happened to be on. With two Ollama
    // routes sharing one daemon (`qwen3:8b` and `gemma3:12b`), refreshing "qwen3:8b" also
    // matched while examining the unrelated gemma route and wrote qwen3's parameter count
    // onto gemma's meta — last name processed wins for every route. Matching each route
    // only against ITS OWN `modelName` (never a caller-supplied one) makes that impossible
    // by construction, and lets every local route refresh in one pass with no argument at
    // all — one `listModels()` call per LOCAL ROUTE, not per route × distinct model name.
    //
    // The routes' providers are asked concurrently — each call is independent and the set is
    // bounded by config — and the reported counts are then applied in route order.
    const targets = this.router
      .routes()
      .filter(
        (route) =>
          route.provider.isLocal && (modelName === undefined || route.modelName === modelName),
      );
    const refreshed = await Promise.all(
      targets.map(async (route) => ({
        route,
        parameterCount: await reportedParameterCount(route),
      })),
    );
    for (const { route, parameterCount } of refreshed) {
      if (parameterCount !== undefined) {
        this.router.registerRoute(route.provider, route.modelName, { parameterCount });
      }
    }
  }

  get llmRouter(): LlmRouter {
    return this.router;
  }

  /**
   * The servers behind the registered routes, in the order of their first route. The gateway builds
   * one provider per route, so the provider OBJECT does not say whether two routes share a server;
   * `serverKey` does.
   */
  private servers(): ModelServer[] {
    const found = new Map<unknown, ModelServer>();
    for (const { provider, routeId } of this.router.routes()) {
      const key =
        provider.serverKey === undefined
          ? provider
          : JSON.stringify([provider.providerId, provider.serverKey]);
      const known = found.get(key);
      if (known === undefined) found.set(key, { provider, routeIds: [routeId] });
      else known.routeIds.push(routeId);
    }
    return [...found.values()];
  }

  async listAllModels(): Promise<LlmModelInfo[]> {
    // One listing per SERVER: two routes on one Ollama would otherwise list each of its models twice.
    // Asked concurrently, then merged and synced to `llm_models` in that same order.
    const listed = await Promise.all(
      this.servers().map((server) => listIfAvailable(server.provider)),
    );
    const results: LlmModelInfo[] = [];
    for (const models of listed) {
      results.push(...models);
      this.syncModelsToDb(models);
    }
    return results;
  }

  /**
   * Availability per provider VENDOR id, for `llm.getStatus`.
   *
   * The result is a NULL-PROTOTYPE object, and that is load-bearing rather than defensive style.
   * `providerId` is an open string — `makeRouteId` rejects only `/` and the empty string — so a
   * provider could legitimately be named `__proto__`. Assigning that key to a plain `{}` hits
   * `Object.prototype`'s setter instead of creating a property: the write silently does nothing,
   * `Object.keys` omits it, `JSON.stringify` omits it, and the RPC answers as though the route did
   * not exist. A route that IS registered reporting no status at all is worse than reporting it
   * unavailable — silent omission is indistinguishable from "never configured".
   *
   * `Object.create(null)` has no such setter, so every id round-trips as an ordinary key.
   */
  async checkAvailability(): Promise<Record<string, boolean>> {
    const result = Object.create(null) as Record<string, boolean>;
    // The FIRST route per vendor id answers for it. Every vendor is asked concurrently and the
    // answers are written back in first-registration order.
    const firstByVendor = new Map<string, LlmProvider>();
    for (const route of this.router.routes()) {
      const id = route.provider.providerId;
      if (!firstByVendor.has(id)) firstByVendor.set(id, route.provider);
    }
    const answers = await Promise.all(
      [...firstByVendor].map(
        async ([id, provider]) => [id, await availableOrFalse(provider)] as const,
      ),
    );
    for (const [id, available] of answers) {
      result[id] = available;
    }
    return result;
  }

  /**
   * Availability of one registered route, answered through the probe THIS registry owns — the
   * same instance `LlmRouter` was constructed with, and therefore the same cache route selection
   * consults.
   *
   * Exists because `ipc/llm-rpc.ts`'s `llm.status` used to construct a `RouteAvailabilityProbe`
   * of its own per request. That bypassed the shared cache entirely and could report a DIFFERENT
   * availability snapshot than the one the router had just routed on — "ollama/qwen3:8b:
   * available" in `nimbus llm status` while `nimbus ask` was answering from the fallback,
   * with nothing to reconcile the two. Threading it through the registry (which already holds
   * the reference, for `pullModel`'s `invalidate()`) rather than adding a public probe accessor
   * to `LlmRouter` keeps the reach-into-router-internals shape out of the IPC layer.
   */
  async checkRoute(route: ModelRoute): Promise<RouteAvailability> {
    return await this.probe.check(route);
  }

  /**
   * Resolves which SERVER a lifecycle call (`pullModel`/`loadModel`/`unloadModel`) must reach, and
   * returns one of its providers.
   *
   * The constraint that shaped this: pulling a model that has NO route yet is the PRIMARY use of
   * pull, so lifecycle cannot key on `routeId` — the model being pulled has no route by
   * definition. Keying on `providerId` alone was the previous answer, resolved with a
   * first-match `.find(...)`; with two Ollama daemons registered at different base URLs that
   * silently sent the pull to whichever was configured FIRST, downloading gigabytes onto the
   * wrong machine with a success message.
   *
   * The resolution keeps vendor-id addressing (so route-less pulls still work) and closes the
   * silent-wrong-target hole by refusing to guess:
   *
   * - one server carries the vendor id → use it (the overwhelmingly common case, however many
   *   routes that server has);
   * - several servers carry it → THROW, naming every candidate route, rather than picking one. An
   *   ambiguous pull has no safe default: both answers are a multi-gigabyte download against a
   *   daemon the user may not have meant;
   * - `target.routeId` supplied → that route's provider, after checking the route exists and
   *   actually belongs to `providerId` (a mismatch is a caller bug, not a silent override).
   */
  private resolveLifecycleProvider(providerId: string, target: LlmLifecycleTarget): LlmProvider {
    const routeId = target.routeId;
    if (routeId !== undefined) {
      const route = this.router.routeFor(routeId);
      if (route === undefined) throw new Error(`Route not registered: ${routeId}`);
      if (route.provider.providerId !== providerId) {
        throw new Error(
          `Route "${routeId}" belongs to provider "${route.provider.providerId}", not "${providerId}"`,
        );
      }
      return route.provider;
    }
    const servers = this.servers().filter((server) => server.provider.providerId === providerId);
    const first = servers[0];
    if (first === undefined) throw new Error(`Provider not registered: ${providerId}`);
    if (servers.length === 1) return first.provider;
    const candidates = servers.map((server) => server.routeIds.join(" + ")).join("; ");
    throw new Error(
      `Provider "${providerId}" is registered on ${servers.length} distinct endpoints — ` +
        `pass routeId to name which one. Candidates: ${candidates}`,
    );
  }

  // Lifecycle methods key on `providerId`, and the model stays an argument — never the
  // route id. `OllamaProvider.pullModel(modelName)` posts its argument to the shared
  // daemon, so any registered instance of a providerId can pull/load/unload any model;
  // requiring a matching route would make it impossible to pull a model that has no
  // route yet, which is the primary use of pull. `target.routeId` is the optional
  // tie-breaker for when one vendor id has several daemons — see
  // `resolveLifecycleProvider`, which refuses to guess rather than taking the first.
  async loadModel(
    provider: string,
    modelName: string,
    target: LlmLifecycleTarget = {},
  ): Promise<void> {
    const p = this.resolveLifecycleProvider(provider, target);
    if (p.loadModel === undefined) throw cannotMove(provider);
    await p.loadModel(modelName);
  }

  async unloadModel(
    provider: string,
    modelName: string,
    target: LlmLifecycleTarget = {},
  ): Promise<void> {
    const p = this.resolveLifecycleProvider(provider, target);
    if (p.unloadModel === undefined) throw cannotMove(provider);
    await p.unloadModel(modelName);
  }

  async pullModel(
    provider: string,
    modelName: string,
    opts: {
      signal?: AbortSignal;
      onProgress?: (p: PullProgressChunk) => void;
      routeId?: string;
    } = {},
  ): Promise<void> {
    const { routeId, ...providerOpts } = opts;
    // Spread-conditional rather than `{ routeId }`: under `exactOptionalPropertyTypes`, an
    // explicit `routeId: undefined` is a different type from an absent key.
    const p = this.resolveLifecycleProvider(provider, routeId === undefined ? {} : { routeId });
    if (typeof p.pullModel !== "function") {
      throw new TypeError(`Provider ${provider} does not support pullModel`);
    }
    // `routeId` is a REGISTRY-side discriminator; it is destructured off above rather than
    // forwarded, so no provider ever receives a key its own `pullModel` contract does not name.
    await p.pullModel(modelName, providerOpts);
    // Only on success: a failed pull must not clear the cache. Without this, a freshly
    // pulled model keeps reporting `model_absent` for up to
    // ROUTE_AVAILABILITY_POSITIVE_TTL_MS, which looks exactly like the pull having failed.
    this.probe.invalidate(provider);
  }

  async getRouterStatus(): Promise<Awaited<ReturnType<LlmRouter["getStatus"]>>> {
    return await this.router.getStatus();
  }

  private syncModelsToDb(models: LlmModelInfo[]): void {
    const now = Date.now();
    for (const m of models) {
      try {
        dbRun(
          this.db,
          `INSERT INTO llm_models (provider, model_name, parameter_count, context_window, quantization, vram_estimate_mb, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(provider, model_name) DO UPDATE SET
             parameter_count = excluded.parameter_count,
             context_window = excluded.context_window,
             quantization = excluded.quantization,
             vram_estimate_mb = excluded.vram_estimate_mb,
             last_seen_at = excluded.last_seen_at`,
          [
            m.provider,
            m.modelName,
            m.parameterCount ?? null,
            m.contextWindow ?? null,
            m.quantization ?? null,
            m.vramEstimateMb ?? null,
            now,
          ],
        );
      } catch {
        /* best-effort */
      }
    }
  }
}
