import type { Database } from "bun:sqlite";
import { userInfo } from "node:os";
import { AgentCoordinator, type SubTask, type SubTaskResult } from "../engine/coordinator.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import type { CatchupBrief, CatchupItem, CatchupSection, GapNote } from "./_lib/findings.ts";
import { detectEmptyIndex } from "./_lib/gap-notes.ts";
import { type GitRunner, resolveSelfPerson } from "./_lib/self-person.ts";
import { subAgent } from "./_lib/sub-agent.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

const DEFAULT_SINCE_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_SINCE_MS = 90 * 24 * 60 * 60 * 1000;
const PER_SERVICE_QUOTA = 50;

export type CatchupInput = {
  sinceMs?: number;
  service?: string;
  mePersonIdOverride?: string;
  runGitOverride?: GitRunner;
  osUsernameOverride?: string;
};

export type CatchupContext = {
  db: Database;
  runner?: SynthesisRunner;
  notify: (method: string, params: unknown) => void;
  sessionId: string;
};

export type Involvement = {
  ownedServices: string[];
  activeRepos: string[];
  incidentServices: string[];
  collaboratorPersonIds: string[];
};

export type WindowItem = {
  id: string;
  service: string;
  title: string;
  modifiedAt: number;
  repoLabel: string | null;
  authorPersonId: string | null;
};

type SubAgentResult = {
  ownedServices?: string[];
  activeRepos?: string[];
  incidentServices?: string[];
  collaboratorPersonIds?: string[];
  windowItems?: WindowItem[];
  gap?: GapNote;
};

function unresolvedIdentityGap(): GapNote {
  return {
    category: "missing_user_identity",
    detail:
      "Could not resolve the current user — no override / git email / connected GitHub account / OS username matched a known person.",
    remediation:
      "Set `[user] me_person_id` in your active profile's nimbus.toml, or run `nimbus people search <you>` to find your person id.",
  };
}

/** Named when `--service` is no source with indexed items: an empty digest would read as a quiet week. */
function unknownSourceGap(db: Database, service: string): GapNote | null {
  if (db.query("SELECT 1 FROM item WHERE service = ? LIMIT 1").get(service) !== null) return null;
  const known = db.query("SELECT DISTINCT service FROM item ORDER BY service").all() as {
    service: string;
  }[];
  return {
    category: "missing_connector",
    detail:
      `\`${service}\` is not a source with indexed items, so nothing can be listed. Here \`--service\` ` +
      "names a connected source, not a `[ci.service.<id>]` entry of `nimbus.toml`.",
    remediation:
      known.length === 0
        ? "Connect a source first: `nimbus connector auth <name>`."
        : `Use one of: ${known.map((k) => k.service).join(", ")}.`,
  };
}

function failedSubAgentGap(r: SubTaskResult): GapNote {
  return {
    category: "missing_connector",
    detail: `catchup sub-agent #${r.taskIndex} failed${
      r.errorText === undefined ? "" : `: ${r.errorText}`
    }`,
  };
}

function mergeSubAgentResult(
  decoded: SubAgentResult,
  involvement: Involvement,
  windowItems: WindowItem[],
  subAgentGaps: GapNote[],
): void {
  if (decoded.ownedServices !== undefined) involvement.ownedServices.push(...decoded.ownedServices);
  if (decoded.activeRepos !== undefined) involvement.activeRepos.push(...decoded.activeRepos);
  if (decoded.incidentServices !== undefined)
    involvement.incidentServices.push(...decoded.incidentServices);
  if (decoded.collaboratorPersonIds !== undefined)
    involvement.collaboratorPersonIds.push(...decoded.collaboratorPersonIds);
  if (decoded.windowItems !== undefined) windowItems.push(...decoded.windowItems);
  if (decoded.gap !== undefined) subAgentGaps.push(decoded.gap);
}

export async function runCatchup(input: CatchupInput, ctx: CatchupContext): Promise<CatchupBrief> {
  const start = performance.now();
  const sinceMs = Math.min(input.sinceMs ?? DEFAULT_SINCE_MS, MAX_SINCE_MS);

  const preflightGaps: GapNote[] = [];
  const empty = detectEmptyIndex(ctx.db);
  if (empty !== null) preflightGaps.push(empty);

  const osUsername = input.osUsernameOverride ?? safeOsUsername();
  const resolution = await resolveSelfPerson(ctx.db, {
    ...(input.mePersonIdOverride === undefined ? {} : { override: input.mePersonIdOverride }),
    ...(input.runGitOverride === undefined ? {} : { runGit: input.runGitOverride }),
    osUsername,
  });
  if (resolution.source === "unresolved") {
    preflightGaps.push(unresolvedIdentityGap());
  }

  const coordinator = new AgentCoordinator({
    sessionId: ctx.sessionId,
    parentId: `catchup:${ctx.sessionId}`,
    depth: 1,
    toolCallCount: { value: 0 },
  });
  const selfPersonId = resolution.personId;
  const tasks: SubTask[] = [
    subAgent(() => subOwnedServices(ctx.db, selfPersonId)),
    subAgent(() => subActiveRepos(ctx.db, selfPersonId)),
    subAgent(() => subRespondedIncidents(ctx.db, selfPersonId)),
    subAgent(() => subCollaborators(ctx.db, selfPersonId)),
    subAgent(() => subWindowItems(ctx.db, sinceMs)),
  ];
  const results = await coordinator.run(tasks);

  const involvement: Involvement = {
    ownedServices: [],
    activeRepos: [],
    incidentServices: [],
    collaboratorPersonIds: [],
  };
  const windowItems: WindowItem[] = [];
  const subAgentGaps: GapNote[] = [];
  for (const r of results) {
    if (r.status !== "done" || r.text === undefined) {
      subAgentGaps.push(failedSubAgentGap(r));
      continue;
    }
    const decoded: SubAgentResult = JSON.parse(r.text);
    mergeSubAgentResult(decoded, involvement, windowItems, subAgentGaps);
  }

  // F3: a brief that cannot personalise must SAY SO. Every involvement axis came back empty on a
  // real 13,183-item index, every item scored the identical default 0.1 with reason "default",
  // and `gaps: []` asserted nothing was missing — while the command is documented as a
  // "personalised retrospective digest weighted by your involvement".
  //
  // Keyed on the involvement signal rather than on the scores: `scoreAndGroup` gives every item
  // the same default when there is nothing to weigh by, so the empty axes are the CAUSE and the
  // uniform scores are its symptom. Naming the cause is what makes the note actionable.
  const noInvolvementSignal =
    involvement.ownedServices.length === 0 &&
    involvement.activeRepos.length === 0 &&
    involvement.incidentServices.length === 0 &&
    involvement.collaboratorPersonIds.length === 0;
  const involvementGaps: GapNote[] = noInvolvementSignal
    ? [
        {
          category: "missing_user_identity",
          detail:
            "No involvement signal was found for you on any axis — owned services, active repos, " +
            "incident services or collaborators — so nothing below is weighted by your activity. " +
            "The list is ordered by recency, and every relevance score is the same default.",
          remediation:
            "Usually a split identity: run `nimbus people search <you>` and, if two records hold " +
            "one human, `nimbus people link <a> <b>`. Otherwise the index holds no activity for " +
            "you in this window yet.",
        },
      ]
    : [];

  let sections = scoreAndGroup(windowItems, involvement);
  if (input.service !== undefined) {
    sections = sections.filter((s) => s.serviceId === input.service);
    const gap = unknownSourceGap(ctx.db, input.service);
    if (gap !== null) preflightGaps.push(gap);
  }

  return {
    kind: "catchup",
    agentVersion: 1,
    generatedAt: Date.now(),
    latencyMs: Math.round(performance.now() - start),
    gaps: [...preflightGaps, ...subAgentGaps, ...involvementGaps],
    query: { sinceMs },
    selfPersonId: resolution.personId,
    involvement,
    sections,
  };
}

export function emitCatchupBrief(
  input: CatchupInput,
  ctx: CatchupContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "catchup.briefReady",
    briefErrorMethod: "catchup.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runCatchup(input, ctx),
  });
}

function safeOsUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

const SCORE_OWNED_SERVICE = 1;
const SCORE_ACTIVE_REPO = 0.7;
const SCORE_INCIDENT_SERVICE = 0.7;
const SCORE_COLLABORATOR = 0.5;
const SCORE_DEFAULT = 0.1;

function scoreItem(
  item: WindowItem,
  involvement: Involvement,
): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let raw = 0;
  if (involvement.ownedServices.includes(item.service)) {
    raw += SCORE_OWNED_SERVICE;
    reasons.push(`owned_service:${item.service}`);
  }
  if (item.repoLabel !== null && involvement.activeRepos.includes(item.repoLabel)) {
    raw += SCORE_ACTIVE_REPO;
    reasons.push(`active_repo:${item.repoLabel}`);
  }
  if (involvement.incidentServices.includes(item.service)) {
    raw += SCORE_INCIDENT_SERVICE;
    reasons.push(`incident_service:${item.service}`);
  }
  if (
    item.authorPersonId !== null &&
    involvement.collaboratorPersonIds.includes(item.authorPersonId)
  ) {
    raw += SCORE_COLLABORATOR;
    reasons.push(`collaborator:${item.authorPersonId}`);
  }
  if (raw === 0) {
    raw = SCORE_DEFAULT;
    reasons.push("default");
  }
  const score = Math.min(raw, 1);
  return { score, reasons };
}

export function scoreAndGroup(items: WindowItem[], involvement: Involvement): CatchupSection[] {
  if (items.length === 0) return [];
  const buckets = new Map<string, { items: CatchupItem[]; aggregate: number; total: number }>();
  for (const item of items) {
    const { score, reasons } = scoreItem(item, involvement);
    const ci: CatchupItem = {
      itemId: item.id,
      title: item.title,
      modifiedAt: item.modifiedAt,
      relevanceScore: score,
      relevanceReasons: reasons,
    };
    const slot = buckets.get(item.service);
    if (slot === undefined) {
      buckets.set(item.service, { items: [ci], aggregate: score, total: 1 });
    } else {
      slot.items.push(ci);
      slot.aggregate += score;
      slot.total += 1;
    }
  }
  const ordered = [...buckets.entries()].map(([serviceId, slot]) => ({
    serviceId,
    aggregate: slot.aggregate,
    section: {
      serviceId,
      totalItemsInWindow: slot.total,
      items: slot.items.toSorted((a, b) => {
        if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
        return b.modifiedAt - a.modifiedAt;
      }),
    } satisfies CatchupSection,
  }));
  ordered.sort((a, b) => b.aggregate - a.aggregate);
  return ordered.map((o) => o.section);
}

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

function subOwnedServices(db: Database, selfPersonId: string | null): SubAgentResult {
  if (selfPersonId === null) return { ownedServices: [] };
  const ninetyDaysAgo = Date.now() - NINETY_DAYS_MS;
  const rows = db
    .query(
      `SELECT service, COUNT(*) AS n
         FROM item
         WHERE author_id = ? AND modified_at >= ?
         GROUP BY service
         HAVING n >= 5
         ORDER BY n DESC`,
    )
    .all(selfPersonId, ninetyDaysAgo) as Array<{ service: string; n: number }>;
  return { ownedServices: rows.map((r) => r.service) };
}

function subActiveRepos(db: Database, selfPersonId: string | null): SubAgentResult {
  if (selfPersonId === null) return { activeRepos: [] };
  const ninetyDaysAgo = Date.now() - NINETY_DAYS_MS;
  const rows = db
    .query(
      `SELECT DISTINCT
         substr(external_id, 1, instr(external_id, '#') - 1) AS repo_label
         FROM item
         WHERE author_id = ?
           AND modified_at >= ?
           AND type = 'pr'
           AND instr(external_id, '#') > 0`,
    )
    .all(selfPersonId, ninetyDaysAgo) as Array<{ repo_label: string }>;
  return { activeRepos: rows.map((r) => r.repo_label).filter((s) => s.length > 0) };
}

function subRespondedIncidents(db: Database, selfPersonId: string | null): SubAgentResult {
  if (selfPersonId === null) return { incidentServices: [] };
  const ninetyDaysAgo = Date.now() - NINETY_DAYS_MS;
  const rows = db
    .query(
      `SELECT DISTINCT i.service AS service
         FROM graph_relation r
         JOIN graph_entity   pe ON pe.id = r.from_id AND pe.type = 'person' AND pe.external_id = ?
         JOIN graph_entity   ie ON ie.id = r.to_id   AND ie.type = 'incident'
         JOIN item           i  ON i.id = ie.external_id
         WHERE r.type = 'resolves' AND i.modified_at >= ?`,
    )
    .all(selfPersonId, ninetyDaysAgo) as Array<{ service: string }>;
  return { incidentServices: rows.map((r) => r.service) };
}

function subCollaborators(db: Database, selfPersonId: string | null): SubAgentResult {
  if (selfPersonId === null) return { collaboratorPersonIds: [] };
  const ninetyDaysAgo = Date.now() - NINETY_DAYS_MS;
  const rows = db
    .query(
      `SELECT author_id AS person_id, COUNT(*) AS n
         FROM item
         WHERE author_id IS NOT NULL
           AND author_id != ?
           AND modified_at >= ?
           AND instr(external_id, '#') > 0
           AND substr(external_id, 1, instr(external_id, '#') - 1) IN (
             SELECT DISTINCT substr(external_id, 1, instr(external_id, '#') - 1)
               FROM item
               WHERE author_id = ? AND modified_at >= ? AND instr(external_id, '#') > 0
           )
         GROUP BY author_id
         HAVING n >= 3`,
    )
    .all(selfPersonId, ninetyDaysAgo, selfPersonId, ninetyDaysAgo) as Array<{
    person_id: string;
    n: number;
  }>;
  return { collaboratorPersonIds: rows.map((r) => r.person_id) };
}

/**
 * Item types that describe what a repository HOLDS, not something that happened. The local code
 * index stamps a dependency with the time of each sync, and a symbol or an import with its file's
 * modification time, so they always fall inside the window, and a digest of "what happened while you were away"
 * listed `typescript@^7.0.2` and `childExitCode (function)` as activity. A commit is the event
 * that changed them, and commits stay.
 */
const INVENTORY_TYPES: readonly string[] = ["code_import", "code_symbol", "dependency"];

function subWindowItems(db: Database, sinceMs: number): SubAgentResult {
  const sinceCutoff = Date.now() - sinceMs;
  const rows = db
    .query(
      `SELECT id, service, title, modified_at,
              CASE WHEN instr(external_id, '#') > 0
                   THEN substr(external_id, 1, instr(external_id, '#') - 1)
                   ELSE NULL END AS repo_label,
              author_id
         FROM item
         WHERE modified_at >= ?
           AND type NOT IN (${INVENTORY_TYPES.map(() => "?").join(", ")})
         ORDER BY service ASC, modified_at DESC`,
    )
    .all(sinceCutoff, ...INVENTORY_TYPES) as Array<{
    id: string;
    service: string;
    title: string;
    modified_at: number;
    repo_label: string | null;
    author_id: string | null;
  }>;
  const perService = new Map<string, number>();
  const out: WindowItem[] = [];
  for (const r of rows) {
    const used = perService.get(r.service) ?? 0;
    if (used >= PER_SERVICE_QUOTA) continue;
    perService.set(r.service, used + 1);
    out.push({
      id: r.id,
      service: r.service,
      title: r.title,
      modifiedAt: r.modified_at,
      repoLabel: r.repo_label,
      authorPersonId: r.author_id,
    });
  }
  return { windowItems: out };
}
