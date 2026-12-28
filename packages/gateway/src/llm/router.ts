import { throwIfAskStopped } from "./ask-stopped.ts";
import type { LlmProviderError } from "./provider-error.ts";
import { type RouteAvailability, RouteAvailabilityProbe } from "./route-availability.ts";
import {
  addSkipped,
  type BelowFloorRoute,
  type SkippedRoute,
  skippedRoute,
  watchStreaming,
} from "./route-failover.ts";
import { makeRouteId } from "./route-id.ts";
import { isTransportFailure, throwWalkFailure } from "./route-walk-failure.ts";
import { CONTEXT_OVERFLOW_THRESHOLD, fitPromptOrFallback } from "./router/context-fit.ts";
import { baseOrderedRoutes, meetsCapabilityFloor, withPinFirst } from "./router/route-order.ts";
import { routeReason } from "./router/route-reason.ts";
import type { LlmRouterConfig, LlmTaskStatus, ResolvedSynthesisProvider } from "./router/types.ts";
import type {
  LlmGenerateOptions,
  LlmGenerateResult,
  LlmProvider,
  LlmTaskType,
  ModelRoute,
  ProviderMeta,
} from "./types.ts";

export { midTruncate } from "./router/context-fit.ts";
export type { LlmRouterConfig, LlmTaskStatus, ResolvedSynthesisProvider } from "./router/types.ts";
export type { ProviderMeta } from "./types.ts";

export class LlmRouter {
  private readonly routeMap = new Map<string, ModelRoute>();
  private readonly config: LlmRouterConfig;
  // One long-lived probe shared by every walk (its per-provider-INSTANCE cache amortizes checks
  // within the TTL). Injected so `LlmRegistry` can `invalidate()` it after a pull.
  private readonly availability: RouteAvailabilityProbe;
  // A private MUTABLE copy of `config.taskPins`; `orderedRoutes` reads THIS, never `config`.
  private readonly taskPins: Map<LlmTaskType, string>;

  constructor(
    config: LlmRouterConfig,
    probe: RouteAvailabilityProbe = new RouteAvailabilityProbe(),
  ) {
    this.config = config;
    this.availability = probe;
    this.taskPins = new Map(config.taskPins ?? []);
  }

  registerRoute(provider: LlmProvider, modelName: string, meta: ProviderMeta = {}): void {
    const routeId = makeRouteId(provider.providerId, modelName);
    this.routeMap.set(routeId, { routeId, provider, modelName, meta });
  }

  routes(): readonly ModelRoute[] {
    return [...this.routeMap.values()];
  }

  routeFor(routeId: string): ModelRoute | undefined {
    return this.routeMap.get(routeId);
  }

  /**
   * Re-pins `task` to `routeId` for the lifetime of this router instance (`nimbus llm use`).
   *
   * Writes the router's own MUTABLE `taskPins` copy, never the immutable `config`. Persisting the
   * pin is the CALLER's job (`ipc/llm-rpc.ts` `handleLlmUse`, which validates via `routeFor()`
   * first); `routeId` is taken on faith because `orderedRoutes` fails open on an unresolvable pin.
   */
  setTaskPin(task: LlmTaskType, routeId: string): void {
    this.taskPins.set(task, routeId);
  }

  prefersLocal(): boolean {
    return this.config.preferLocal;
  }

  /**
   * Whether `[llm] enforce_air_gap` is set.
   *
   * Unlike {@link prefersLocal} (a PREFERENCE that may fall back to remote) this is a REFUSAL; it
   * lets paths that do NOT go through the router be held to the same rule.
   */
  enforcesAirGap(): boolean {
    return this.config.enforceAirGap;
  }

  // `opts.preferLocal` overrides `config.preferLocal` for this call only (e.g. research briefs
  // honoring `[briefs].prefer_local` independently of `[llm].prefer_local` — source text is
  // privacy-sensitive enough to warrant its own knob). Omitted, behavior is unchanged.
  async selectRoute(
    task: LlmTaskType,
    opts?: { preferLocal?: boolean },
  ): Promise<ModelRoute | undefined> {
    return this.firstAvailableRoute(task, (r) => this.probeAvailable(r), opts?.preferLocal);
  }

  /** At least one eligible route, and every one's provider `isLocal` (I34); no probe: a down route still counts. */
  async answersOnlyLocally(task: LlmTaskType): Promise<boolean> {
    const routes: ModelRoute[] = [];
    for await (const r of this.eligibleRoutes(task, async () => true)) routes.push(r);
    return routes.length > 0 && routes.every((r) => r.provider.isLocal);
  }

  async selectProvider(
    task: LlmTaskType,
    opts?: { preferLocal?: boolean },
  ): Promise<LlmProvider | undefined> {
    const route = await this.selectRoute(task, opts);
    return route?.provider;
  }

  /**
   * Resolve the provider a `[agents]` brief synthesis attempt would use for the `"reasoning"` task, with
   * `isLocal` read off the resolved route's provider (not a bare `remote` flag). Reuses `selectRoute`, so
   * air-gap and the capability floor apply. `preferLocal` defaults to `config.preferLocal`; a caller with its own
   * local-preference precedent (`briefs/brief-llm-adapter.ts`) passes its own, because inheriting
   * `[llm].prefer_local = false` would resolve a remote provider first and `[agents] synthesis = "local"` would
   * then refuse the attempt as `no_eligible_provider` although a healthy local one exists.
   */
  async resolveForSynthesis(
    preferLocal: boolean = this.config.preferLocal,
  ): Promise<ResolvedSynthesisProvider | undefined> {
    const route = await this.selectRoute("reasoning", { preferLocal });
    if (route === undefined) {
      return undefined;
    }
    return {
      providerId: route.provider.providerId,
      modelName: route.modelName,
      isLocal: route.provider.isLocal,
    };
  }

  /**
   * Generates markdown from the EXACT route `resolveForSynthesis()` resolved — never
   * re-selects — so the provider actually invoked always matches the one a caller classified as
   * local/remote.
   *
   * `egressMethod` names the `egress_ledger` row this call produces IF the resolved route is
   * non-local; it does NOT decide whether one is written. That is derived from the provider
   * inside `wrapLedgeredProvider` (I29), which `LlmRegistry.addRoute` applied before the route
   * ever entered this table — so a caller that omits the argument still cannot generate
   * unledgered remote egress, it only gets the default `llm.generate.<task>` method name.
   */
  async generateMarkdown(
    prompt: string,
    resolved: ResolvedSynthesisProvider,
    egressMethod?: string,
  ): Promise<string> {
    const route = this.routeFor(makeRouteId(resolved.providerId, resolved.modelName));
    if (route === undefined) {
      throw new Error(`LLM provider "${resolved.providerId}" is no longer registered`);
    }
    const result = await route.provider.generate({
      task: "reasoning",
      prompt,
      // Spread-conditional, not `{ egressMethod }`: under `exactOptionalPropertyTypes` an
      // explicit `egressMethod: undefined` is a different type from an absent key.
      ...(egressMethod === undefined ? {} : { egressMethod }),
    });
    return result.text;
  }

  // Walks the task's route priority order (respecting air-gap and the capability floor) and
  // returns the first route whose provider's availability check resolves true. The check is
  // injected so callers can share a memoized probe across many tasks (see getStatus).
  // `preferLocal`, when provided, overrides `config.preferLocal` for this call only.
  /**
   * Every route passing the task's gates, in priority order — air-gap exclusion FIRST, so a
   * non-local route is never a candidate under `enforce_air_gap` however a consumer walks this.
   *
   * A LAZY generator, deliberately. `generate()` needs to continue past a failed route while
   * `firstAvailableRoute` must stop at the first hit, and returning an array would make the
   * latter probe every remaining route on every call — a real cost, since a local provider's
   * availability probe pays a connection attempt. Laziness lets both share ONE definition of the
   * gates instead of keeping two copies that can drift apart.
   */
  private async *eligibleRoutes(
    task: LlmTaskType,
    isAvailable: (route: ModelRoute) => Promise<boolean>,
    preferLocal?: boolean,
  ): AsyncGenerator<ModelRoute> {
    for (const route of this.orderedRoutes(task, preferLocal)) {
      if (this.config.enforceAirGap && !route.provider.isLocal) continue;
      if (!this.meetsFloor(route, task)) continue;
      if (await isAvailable(route)) yield route; // NOSONAR S9382: lazy priority walk - a route is probed only when the consumer pulls past the previous one
    }
  }

  private async firstAvailableRoute(
    task: LlmTaskType,
    isAvailable: (route: ModelRoute) => Promise<boolean>,
    preferLocal?: boolean,
  ): Promise<ModelRoute | undefined> {
    // Pull ONE value from the lazy generator rather than `for await ... return`, which reads as
    // a loop whose body always exits on the first iteration — correct, but a static analyser
    // flags it and a reader has to prove it. Taking the iterator explicitly says "the first
    // eligible route" outright, and `return()` releases the generator so the routes behind it are
    // never probed.
    const routes = this.eligibleRoutes(task, isAvailable, preferLocal);
    const first = await routes.next();
    await routes.return(undefined);
    return first.done === true ? undefined : first.value;
  }

  // The pin is a REORDER of the base ordering, so it adds no route the gates would not admit.
  private orderedRoutes(
    task: LlmTaskType,
    preferLocal: boolean = this.config.preferLocal,
  ): ModelRoute[] {
    const base = baseOrderedRoutes(this.routes(), this.config.routePriority, preferLocal);
    return withPinFirst(base, this.taskPins.get(task));
  }

  private meetsFloor(route: ModelRoute, task: LlmTaskType): boolean {
    return meetsCapabilityFloor(route, task, this.config.minReasoningParams);
  }

  // Route-level availability: the daemon is reachable AND reports `route.modelName`.
  private async probeAvailable(route: ModelRoute): Promise<boolean> {
    return (await this.checkRoute(route)).available;
  }

  private async checkRoute(route: ModelRoute): Promise<RouteAvailability> {
    try {
      return await this.availability.check(route);
    } catch {
      return { available: false, reason: "provider_unreachable" }; // a failed check is unavailable
    }
  }

  /** Remote routes air-gap holds back: named in the no-route error so the owner learns why. */
  private airGapBlockedRoutes(): string[] {
    if (!this.config.enforceAirGap) return [];
    return this.routes()
      .filter((r) => !r.provider.isLocal)
      .map((r) => r.routeId);
  }

  /** Routes only the capability floor held back: named in the no-route error so the owner learns why. */
  private belowFloorRoutes(task: LlmTaskType): BelowFloorRoute[] {
    const minimum = this.config.minReasoningParams;
    return this.routes().flatMap((r) => {
      const parameterCount = r.meta.parameterCount;
      if (parameterCount === undefined || this.meetsFloor(r, task)) return [];
      if (this.config.enforceAirGap && !r.provider.isLocal) return [];
      const { providerId } = r.provider;
      return [{ providerId, modelName: r.modelName, parameterCount, minimum }];
    });
  }

  /**
   * Walks the task's priority order, trying each eligible route until one answers.
   *
   * Cloud adapters answer availability OFFLINE (slice 2b §7.4), and a local daemon can die after its
   * probe, so one resolved route is not enough: a transport failure moves on to the next.
   *
   * The retry rule is deliberately NARROW: only a TRANSPORT-class failure continues the walk. An
   * auth- or request-class failure fails identically at the next vendor, so retrying would send
   * the same prompt to a second destination — one more real outbound request and one more
   * `egress_ledger` row — for no better answer. An error with NO classification is treated as
   * non-retryable for the same reason: retrying is the action that costs egress, so it is what has
   * to be earned.
   *
   * ONE PROMPT CAN PRODUCE N LEDGER ROWS across N destinations, and that is CORRECT (each row is
   * a real outbound request; never deduplicate). A result that did not come from the first choice
   * carries `failover` (what was passed over), so the ask can disclose it; when nothing answers,
   * the error names every provider that was down.
   */
  async generate(opts: LlmGenerateOptions): Promise<LlmGenerateResult> {
    let lastError: unknown;
    // Route ids already INVOKED, not merely visited. `fitPromptOrFallback` can redirect an
    // overflowing prompt onto a route still ahead in the walk; without this that destination is
    // called twice for one prompt (two outbound requests, two `egress_ledger` rows, the second
    // buying nothing). The rule above earns one row per DISTINCT destination attempted.
    const attempted = new Set<string>();
    // Routes passed over before one answered (down, key missing, call failed): the failover
    // disclosure on the result, and the provider list in a no-route error.
    const skipped: SkippedRoute[] = [];
    // Passed-over routes, once each; the overflow search's count only when it redirects (below).
    const probeInto =
      (list: SkippedRoute[]) =>
      async (r: ModelRoute): Promise<boolean> => {
        const a = await this.checkRoute(r);
        if (!a.available) addSkipped(list, skippedRoute(r, a.reason));
        return a.available;
      };

    for await (const route of this.eligibleRoutes(opts.task, probeInto(skipped))) {
      const searched: SkippedRoute[] = [];
      const adjusted = await fitPromptOrFallback(opts, route, this.config.enforceAirGap, (tokens) =>
        this.findFallbackRoute(opts.task, tokens, probeInto(searched)),
      );
      const target = adjusted.kind === "route" ? adjusted.route : route;
      if (adjusted.kind === "route") addSkipped(skipped, ...searched); // behind `route` otherwise
      if (attempted.has(target.routeId)) continue;
      throwIfAskStopped(opts.signal); // stopped while the routes were probed: nothing is sent
      attempted.add(target.routeId);
      // A route that already streamed is not failed over: the next answer would follow a partial one.
      const call = watchStreaming(adjusted.opts);
      try {
        const out = await target.provider.generate(call.opts);
        return skipped.length === 0 ? out : { ...out, failover: { skipped } };
      } catch (err) {
        throwIfAskStopped(opts.signal); // a stopped call is not a failed one: no other route is tried
        lastError = err;
        if (!isTransportFailure(err) || call.streamed()) {
          throw err; // Auth, request, or unclassified: the next vendor cannot do better.
        }
        skipped.push(skippedRoute(target, "call_failed", (err as LlmProviderError).message));
        this.availability.invalidate(target.provider.providerId); // do not trust a stale "up"
        // Try the next destination.
      }
    }

    // `attempted.size`, not a visited flag: a walk whose every candidate was already invoked via
    // a fallback redirect has still tried something, and must report THAT failure rather than the
    // misleading "no provider available".
    throwWalkFailure(
      opts.task,
      attempted.size,
      skipped,
      lastError,
      this.airGapBlockedRoutes(),
      this.belowFloorRoutes(opts.task),
    );
  }

  // The next route, in priority order, the overflowing prompt fits in. The SAME gates as the walk
  // (air-gap, capability floor, availability through a recording probe; `generate` discloses those
  // records only if this redirects) plus a context fit with the overflow check's threshold; no declared
  // `contextWindow` is eligible (fail-open). The overflowing route fails its own fit check here.
  private async findFallbackRoute(
    task: LlmTaskType,
    estimatedTokens: number,
    isAvailable: (route: ModelRoute) => Promise<boolean>,
  ): Promise<ModelRoute | undefined> {
    for (const candidate of this.orderedRoutes(task)) {
      if (this.config.enforceAirGap && !candidate.provider.isLocal) continue;
      if (!this.meetsFloor(candidate, task)) continue;
      const window = candidate.meta.contextWindow;
      if (window !== undefined) {
        const limit = Math.floor(window * CONTEXT_OVERFLOW_THRESHOLD);
        if (estimatedTokens > limit) continue;
      }
      if (await isAvailable(candidate)) return candidate;
    }
    return undefined;
  }

  // Finds the highest-priority route for a task based on config (priority order, capability
  // floor, air-gap) WITHOUT calling isAvailable(). Used by getStatus() so that the status entry
  // reflects config intent; isAvailable() is then probed separately.
  private findPreferredRoute(task: LlmTaskType): ModelRoute | undefined {
    for (const route of this.orderedRoutes(task)) {
      if (this.config.enforceAirGap && !route.provider.isLocal) continue;
      if (!this.meetsFloor(route, task)) continue;
      return route;
    }
    return undefined;
  }

  async getStatus(): Promise<Record<LlmTaskType, LlmTaskStatus | undefined>> {
    const tasks: LlmTaskType[] = ["classification", "reasoning", "summarisation", "agent_step"];
    // The four tasks are independent, so their statuses are computed concurrently. That costs no
    // extra probes: the shared `this.availability` probe hands every concurrent `check()` of one
    // provider instance the same in-flight fetch.
    const entries = await Promise.all(
      tasks.map(async (t) => [t, await this.taskStatus(t)] as const),
    );
    return Object.fromEntries(entries) as Record<LlmTaskType, LlmTaskStatus | undefined>;
  }

  /** One task's `getStatus` entry: its preferred route, and the fallback when that route is down. */
  private async taskStatus(t: LlmTaskType): Promise<LlmTaskStatus | undefined> {
    // `probeAvailable` already goes through the shared `this.availability` probe, whose
    // own per-provider-instance TTL cache amortizes repeated checks — a second, per-call
    // cache here (as this used to have) is redundant, and two caching layers with different
    // lifetimes over the same question is how they drift apart.
    const isAvailable = (route: ModelRoute): Promise<boolean> => this.probeAvailable(route);
    const preferred = this.findPreferredRoute(t);
    if (preferred === undefined) {
      return undefined;
    }
    const preferredAvailable = await isAvailable(preferred);
    const entry: LlmTaskStatus = {
      providerId: preferred.provider.providerId,
      modelName: preferred.modelName,
      isAvailable: preferredAvailable,
      reason: routeReason(t, preferred, {
        config: this.config,
        pinnedRouteId: this.taskPins.get(t),
        routes: this.routes(),
      }),
    };
    if (!preferredAvailable) {
      // The preferred provider is down; report the route generate() would actually fall
      // back to (next available in priority order) so status matches real routing.
      const actual = await this.firstAvailableRoute(t, isAvailable);
      // Compared by ROUTE id, not provider id. Two routes on one provider is the normal case
      // now that `(provider, model)` is the key — `ollama/qwen3:8b` down and
      // `ollama/gemma3:12b` answering in its place is precisely the fallback a user needs to
      // see, and a providerId comparison suppressed it as "same provider, nothing to report".
      // A route can only equal itself here, so the self-suppression this guard exists for
      // still holds.
      if (actual !== undefined && actual.routeId !== preferred.routeId) {
        entry.fallback = {
          providerId: actual.provider.providerId,
          modelName: actual.modelName,
        };
      }
    }
    return entry;
  }
}
