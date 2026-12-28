/**
 * What the router learned while walking the route list: which routes it passed over (and why)
 * before one answered, or before it ran out. Pure data plus wording, so the router, the ask
 * engine and the error mapper describe a failover the same way.
 *
 * Provider ids only, never a key, header or URL: this text reaches the answer, `explain last`
 * and CLI stderr.
 */

export type SkippedRouteReason =
  | "provider_unreachable"
  | "model_absent"
  | "not_configured"
  | "call_failed";

export type SkippedRoute = {
  readonly routeId: string;
  readonly providerId: string;
  readonly modelName: string;
  readonly isLocal: boolean;
  readonly reason: SkippedRouteReason;
  /** The failed call's message, for `call_failed` only. */
  readonly detail?: string;
};

/** Carried on a successful `LlmGenerateResult` that did NOT come from the first choice. */
export type LlmFailover = { readonly skipped: readonly SkippedRoute[] };

/** What `NoLlmProviderError` carries: routes that were down, and routes air-gap or the capability floor held back. */
export type NoRouteDetail = {
  readonly skipped: readonly SkippedRoute[];
  readonly airGapBlocked: readonly string[];
  /** Routes the capability floor held back, when there are any: `nimbus llm status` still shows them available. */
  readonly belowFloor?: readonly BelowFloorRoute[];
};

/** A route whose model is smaller than `[llm] min_reasoning_params`, both in billions of parameters. */
export type BelowFloorRoute = {
  readonly providerId: string;
  readonly modelName: string;
  readonly parameterCount: number;
  readonly minimum: number;
};

function phrase(reason: SkippedRouteReason, detail: string | undefined): string {
  switch (reason) {
    case "provider_unreachable":
      return "unreachable";
    case "model_absent":
      return "reachable but the model is not pulled";
    case "not_configured":
      return "not configured (no API key)";
    case "call_failed":
      return detail === undefined || detail === ""
        ? "request failed"
        : `request failed (${detail})`;
  }
}

/** `ollama (qwen3:14b, llama3.2:latest) unreachable; gemini not configured (no API key)`. */
export function describeSkippedRoutes(skipped: readonly SkippedRoute[]): string {
  const groups = new Map<string, { providerId: string; models: string[]; text: string }>();
  for (const s of skipped) {
    const text = phrase(s.reason, s.detail);
    const key = `${s.providerId}\u0000${text}`;
    const g = groups.get(key) ?? { providerId: s.providerId, models: [], text };
    if (!g.models.includes(s.modelName)) g.models.push(s.modelName);
    groups.set(key, g);
  }
  return [...groups.values()]
    .map((g) => `${g.providerId} (${g.models.join(", ")}) ${g.text}`)
    .join("; ");
}

/**
 * What the owner does to put a configured LOCAL model back, one line per route that is down. Empty
 * when no local route was passed over, so the caller keeps the first-time setup.
 *
 * Ollama's steps win: the gateway registers a llama.cpp route of its own when nobody set one up, and
 * telling that owner to start a llama.cpp server would be wrong.
 */
export function localRouteFixes(skipped: readonly SkippedRoute[]): readonly string[] {
  const out = new Set<string>();
  const local = skipped.filter((s) => s.isLocal);
  const ollama = local.filter((s) => s.providerId === "ollama");
  for (const s of ollama.length > 0 ? ollama : local) {
    if (s.reason === "provider_unreachable") {
      out.add(
        s.providerId === "ollama"
          ? "Start Ollama: open its app, or run: ollama serve"
          : `Start the ${s.providerId} server.`,
      );
    } else if (s.reason === "model_absent" && s.providerId === "ollama") {
      out.add(`Pull the model you configured: ollama pull ${s.modelName}`);
      out.add(
        "Or name one you have (ollama list): nimbus config set llm.local_model <model>, then restart: nimbus stop, nimbus start",
      );
    }
  }
  return [...out];
}

/** The error text for "nothing could answer": names every provider that was down. */
export function describeNoRoute(d: NoRouteDetail): string {
  const parts: string[] = [];
  if (d.skipped.length > 0) parts.push(describeSkippedRoutes(d.skipped));
  if (d.airGapBlocked.length > 0) {
    parts.push(`remote route ${d.airGapBlocked.join(", ")} blocked by air-gap mode`);
  }
  for (const r of d.belowFloor ?? []) {
    parts.push(
      `${r.providerId} (${r.modelName}) is too small to answer questions: it has ${String(r.parameterCount)}B parameters and [llm] min_reasoning_params is ${String(r.minimum)}`,
    );
  }
  return `no LLM route is available: ${parts.join("; ")}`;
}

/**
 * The one-line disclosure appended to an answer that came from a fallback route. Names what was
 * down and what answered; says when the answer left the machine.
 */
export const FAILOVER_NOTE_PREFIX = "Note: LLM fallback — ";

export function failoverNote(
  skippedText: string,
  answeredBy: { readonly provider: string; readonly model: string; readonly isLocal: boolean },
): string {
  const where = answeredBy.isLocal ? "locally" : "remotely (the prompt left this machine)";
  return `${FAILOVER_NOTE_PREFIX}${skippedText}; answered ${where} by ${answeredBy.provider}/${answeredBy.model} from [llm].route_priority.`;
}

/** A route as recorded in a failover list; `call_failed` carries the failed call's message. */
export function skippedRoute(
  route: { routeId: string; modelName: string; provider: { providerId: string; isLocal: boolean } },
  reason: SkippedRouteReason | "ok" | "provider_unreachable",
  detail?: string,
): SkippedRoute {
  return {
    routeId: route.routeId,
    providerId: route.provider.providerId,
    modelName: route.modelName,
    isLocal: route.provider.isLocal,
    reason: reason === "ok" ? "provider_unreachable" : reason,
    ...(detail === undefined ? {} : { detail }),
  };
}

/** Appends each entry whose route is not yet in `list`: a route passed over twice is listed once. */
export function addSkipped(list: SkippedRoute[], ...entries: readonly SkippedRoute[]): void {
  for (const e of entries) {
    if (!list.some((s) => s.routeId === e.routeId)) list.push(e);
  }
}

/**
 * Wraps `onToken` so the router can tell whether an attempt already streamed to the consumer. A
 * route that did must not be failed over: the next route's answer would follow the partial one
 * the consumer has shown, while the returned text would be the next route's alone.
 */
export function watchStreaming<T extends { readonly onToken?: (token: string) => void }>(
  opts: T,
): { readonly opts: T; readonly streamed: () => boolean } {
  const sink = opts.onToken;
  if (sink === undefined) return { opts, streamed: () => false };
  let streamed = false;
  const onToken = (token: string): void => {
    streamed = true;
    sink(token);
  };
  return { opts: { ...opts, onToken }, streamed: () => streamed };
}

/** {@link failoverNote} for a `generate` result, or `undefined` when the first choice answered. */
export function failoverNoteForResult(res: {
  readonly provider: string;
  readonly modelUsed: string;
  readonly isLocal: boolean;
  readonly failover?: LlmFailover;
}): string | undefined {
  if (res.failover === undefined) return undefined;
  return failoverNote(describeSkippedRoutes(res.failover.skipped), {
    provider: res.provider,
    model: res.modelUsed,
    isLocal: res.isLocal,
  });
}
