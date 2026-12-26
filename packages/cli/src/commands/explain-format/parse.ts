/** Strict parsing of the `engine.explainLast` reply: anything unexpected is an error, never a guess. */

import type {
  CandidateOutcome,
  ClassifierVerdict,
  CollectedToolCall,
  ContributingPass,
  ExplainLastResult,
  ExplainRecordBase,
  ExplainRecordView,
  FallbackInfo,
  LocalCandidate,
  LocalContextPayload,
  ModelRoute,
  NamedSources,
  PrimaryRetrieval,
  SourceSummaryEntry,
  Truncation,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Runtime narrowing from `unknown` — the IPC response is external data.
// ---------------------------------------------------------------------------

function isRecordObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function bad(where: string): never {
  throw new Error(`ask.explainLast: malformed response at ${where}`);
}

function str(v: unknown, where: string): string {
  if (typeof v !== "string") bad(where);
  return v;
}

function num(v: unknown, where: string): number {
  if (typeof v !== "number") bad(where);
  return v;
}

function bool(v: unknown, where: string): boolean {
  if (typeof v !== "boolean") bad(where);
  return v;
}

function arr(v: unknown, where: string): unknown[] {
  if (!Array.isArray(v)) bad(where);
  return v;
}

function parsePass(v: unknown, where: string): ContributingPass {
  if (!isRecordObj(v)) bad(where);
  const kind = v["kind"];
  if (kind === "primary-hybrid") return { kind };
  if (kind === "quoted") return { kind, query: str(v["query"], `${where}.query`) };
  if (kind === "repo-slug") return { kind, slug: str(v["slug"], `${where}.slug`) };
  if (kind === "item-kind") return { kind, type: str(v["type"], `${where}.type`) };
  if (kind === "listed") {
    const { slug, state } = v;
    return {
      kind,
      ...(slug === undefined ? {} : { slug: str(slug, `${where}.slug`) }),
      ...(state === undefined ? {} : { state: str(state, `${where}.state`) }),
    };
  }
  if (kind === "fallback-term") return { kind, term: str(v["term"], `${where}.term`) };
  bad(`${where}.kind`);
}

function parseScoringFormula(v: unknown, where: string): "hybrid_rrf" | "fts_rank" {
  const s = str(v, where);
  if (s !== "hybrid_rrf" && s !== "fts_rank") bad(where);
  return s;
}

const CANDIDATE_OUTCOMES: ReadonlySet<string> = new Set([
  "shown",
  "cut: probe slice",
  "cut: over cap",
  "cut: service fairness",
]);

function parseOutcome(v: unknown, where: string): CandidateOutcome {
  const s = str(v, where);
  if (!CANDIDATE_OUTCOMES.has(s)) bad(where);
  return s as CandidateOutcome;
}

function parseCandidate(v: unknown, where: string): LocalCandidate {
  if (!isRecordObj(v)) bad(where);
  const modifiedAtRaw = v["modifiedAt"];
  const scoringFormulaRaw = v["scoringFormula"];
  return {
    sourceId: str(v["sourceId"], `${where}.sourceId`),
    service: str(v["service"], `${where}.service`),
    indexedType: str(v["indexedType"], `${where}.indexedType`),
    title: str(v["title"], `${where}.title`),
    ...(modifiedAtRaw === undefined
      ? {}
      : { modifiedAt: num(modifiedAtRaw, `${where}.modifiedAt`) }),
    // Bundled together, mirroring the gateway's own construction (`run-ask.ts`): a candidate
    // either has a full score breakdown or none of it, never a partial one.
    ...(scoringFormulaRaw === undefined
      ? {}
      : {
          score: num(v["score"], `${where}.score`),
          matchScore: num(v["matchScore"], `${where}.matchScore`),
          recencyComponent: num(v["recencyComponent"], `${where}.recencyComponent`),
          servicePriorityComponent: num(
            v["servicePriorityComponent"],
            `${where}.servicePriorityComponent`,
          ),
          scoringFormula: parseScoringFormula(scoringFormulaRaw, `${where}.scoringFormula`),
        }),
    pass: parsePass(v["pass"], `${where}.pass`),
    outcome: parseOutcome(v["outcome"], `${where}.outcome`),
  };
}

/**
 * A `{service, type, count}` row — the shape of both a payload's `discardedTail` entries and a
 * ranking's `sourceSummary` entries.
 */
function parseServiceTypeCount(v: unknown, where: string): SourceSummaryEntry {
  if (!isRecordObj(v)) bad(where);
  return {
    service: str(v["service"], `${where}.service`),
    type: str(v["type"], `${where}.type`),
    count: num(v["count"], `${where}.count`),
  };
}

function parseTruncation(v: unknown, where: string): Truncation {
  if (!isRecordObj(v)) bad(where);
  return {
    shown: num(v["shown"], `${where}.shown`),
    total: num(v["total"], `${where}.total`),
    atLeast: bool(v["atLeast"], `${where}.atLeast`),
  };
}

function parsePrimaryRetrieval(v: unknown, where: string): PrimaryRetrieval {
  if (!isRecordObj(v)) bad(where);
  return {
    vectorRanked: bool(v["vectorRanked"], `${where}.vectorRanked`),
    notes: arr(v["notes"], `${where}.notes`).map((n, i) => str(n, `${where}.notes[${i}]`)),
  };
}

function parseLocalContextPayload(v: unknown, where: string): LocalContextPayload {
  if (!isRecordObj(v)) bad(where);
  const fallbackTermFiredRaw = v["fallbackTermFired"];
  const primaryRetrievalRaw = v["primaryRetrieval"];
  return {
    searchTerms: str(v["searchTerms"], `${where}.searchTerms`),
    ...(primaryRetrievalRaw === undefined
      ? {}
      : {
          primaryRetrieval: parsePrimaryRetrieval(primaryRetrievalRaw, `${where}.primaryRetrieval`),
        }),
    ...(fallbackTermFiredRaw === undefined
      ? {}
      : { fallbackTermFired: str(fallbackTermFiredRaw, `${where}.fallbackTermFired`) }),
    truncation: parseTruncation(v["truncation"], `${where}.truncation`),
    pool: arr(v["pool"], `${where}.pool`).map((c, i) => parseCandidate(c, `${where}.pool[${i}]`)),
    discardedTail: arr(v["discardedTail"], `${where}.discardedTail`).map((d, i) =>
      parseServiceTypeCount(d, `${where}.discardedTail[${i}]`),
    ),
  };
}

function parseToolCall(v: unknown, where: string): CollectedToolCall {
  if (!isRecordObj(v)) bad(where);
  const status = str(v["status"], `${where}.status`);
  if (status !== "ok" && status !== "error") bad(`${where}.status`);
  const paramsJsonRaw = v["paramsJson"];
  const paramsJson = paramsJsonRaw === null ? null : str(paramsJsonRaw, `${where}.paramsJson`);
  const rankingRaw = v["ranking"];
  return {
    toolId: str(v["toolId"], `${where}.toolId`),
    service: str(v["service"], `${where}.service`),
    status,
    durationMs: num(v["durationMs"], `${where}.durationMs`),
    paramsJson,
    ...(rankingRaw === undefined ? {} : { ranking: parseRanking(rankingRaw, `${where}.ranking`) }),
  };
}

function parseRanking(v: unknown, where: string): NonNullable<CollectedToolCall["ranking"]> {
  if (!isRecordObj(v)) bad(where);
  return {
    totalMatches: num(v["totalMatches"], `${where}.totalMatches`),
    itemsInWindow: num(v["itemsInWindow"], `${where}.itemsInWindow`),
    sourceSummary: arr(v["sourceSummary"], `${where}.sourceSummary`).map((s, i) =>
      parseServiceTypeCount(s, `${where}.sourceSummary[${i}]`),
    ),
  };
}

function parseModelRouteValue(v: unknown, where: string): ModelRoute {
  if (!isRecordObj(v)) bad(where);
  return {
    provider: str(v["provider"], `${where}.provider`),
    model: str(v["model"], `${where}.model`),
    isLocal: bool(v["isLocal"], `${where}.isLocal`),
    ...(typeof v["fallbackFrom"] === "string" ? { fallbackFrom: v["fallbackFrom"] } : {}),
  };
}

function parseClassifier(v: unknown, where: string): ClassifierVerdict {
  if (!isRecordObj(v)) bad(where);
  const called = v["called"];
  if (called === false) {
    return { called, reason: str(v["reason"], `${where}.reason`) };
  }
  if (called === true) {
    const entitiesRaw = v["entities"];
    if (!isRecordObj(entitiesRaw)) bad(`${where}.entities`);
    const entities: Record<string, string> = {};
    for (const [k, val] of Object.entries(entitiesRaw)) {
      entities[k] = str(val, `${where}.entities.${k}`);
    }
    return {
      called,
      intent: str(v["intent"], `${where}.intent`),
      confidence: num(v["confidence"], `${where}.confidence`),
      entities,
      destination: str(v["destination"], `${where}.destination`),
    };
  }
  bad(`${where}.called`);
}

function parseFallbackValue(v: unknown, where: string): FallbackInfo {
  if (!isRecordObj(v)) bad(where);
  return { error: str(v["error"], `${where}.error`) };
}

function parseStage(
  v: unknown,
  where: string,
): "classification" | "retrieval" | "model" | "dispatch" {
  const s = str(v, where);
  if (s !== "classification" && s !== "retrieval" && s !== "model" && s !== "dispatch") bad(where);
  return s;
}

function parseSources(v: unknown, where: string): NamedSources {
  if (!isRecordObj(v)) bad(where);
  const names = (key: "services" | "missing"): string[] =>
    arr(v[key], `${where}.${key}`).map((n, i) => str(n, `${where}.${key}[${i}]`));
  return {
    services: names("services"),
    strict: bool(v["strict"], `${where}.strict`),
    missing: names("missing"),
  };
}

function parseBase(v: Record<string, unknown>): ExplainRecordBase {
  const source = str(v["source"], "source");
  if (source !== "chatops" && source !== "local") bad("source");
  const modelRouteRaw = v["modelRoute"];
  const fallbackRaw = v["fallbackFromLocalRouter"];
  const sourcesRaw = v["sources"];
  return {
    askedAt: num(v["askedAt"], "askedAt"),
    durationMs: num(v["durationMs"], "durationMs"),
    question: str(v["question"], "question"),
    source,
    persona: str(v["persona"], "persona"),
    classifier: parseClassifier(v["classifier"], "classifier"),
    ...(modelRouteRaw === undefined
      ? {}
      : { modelRoute: parseModelRouteValue(modelRouteRaw, "modelRoute") }),
    ...(sourcesRaw === undefined ? {} : { sources: parseSources(sourcesRaw, "sources") }),
    ...(fallbackRaw === undefined
      ? {}
      : { fallbackFromLocalRouter: parseFallbackValue(fallbackRaw, "fallbackFromLocalRouter") }),
  };
}

/** Narrows the `record` half of `ask.explainLast`'s wire result. Throws on a malformed shape. */
export function parseExplainRecordView(v: unknown): ExplainRecordView {
  if (!isRecordObj(v)) bad("record");
  const base = parseBase(v);
  const route = v["route"];
  if (route === "empty_index") {
    return { ...base, route };
  }
  if (route === "local_context") {
    return { ...base, route, ...parseLocalContextPayload(v, "record") };
  }
  if (route === "agent_tools") {
    const toolCallsRaw = arr(v["toolCalls"], "toolCalls");
    const localContextRaw = v["localContextAlsoGiven"];
    return {
      ...base,
      route,
      toolCalls: toolCallsRaw.map((t, i) => parseToolCall(t, `toolCalls[${i}]`)),
      ...(localContextRaw === undefined
        ? {}
        : {
            localContextAlsoGiven: parseLocalContextPayload(
              localContextRaw,
              "localContextAlsoGiven",
            ),
          }),
    };
  }
  if (route === "plan_dispatch") {
    return { ...base, route, plan: str(v["plan"], "plan") };
  }
  if (route === "failed") {
    const planRaw = v["plan"];
    return {
      ...base,
      route,
      stage: parseStage(v["stage"], "stage"),
      error: str(v["error"], "error"),
      ...(planRaw === undefined ? {} : { plan: str(planRaw, "plan") }),
    };
  }
  bad("route");
}

/** Narrows the whole `ask.explainLast` wire result from `unknown`. Throws on a malformed shape. */
export function parseExplainLastResult(v: unknown): ExplainLastResult {
  if (!isRecordObj(v)) bad("<root>");
  if (v["record"] === null) {
    const reason = v["reason"];
    if (reason !== "no_ask_since_start") bad("reason");
    return { record: null, reason };
  }
  return { record: parseExplainRecordView(v["record"]) };
}
