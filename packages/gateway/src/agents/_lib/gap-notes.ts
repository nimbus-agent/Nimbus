import type { Database } from "bun:sqlite";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import type { GapNote } from "./findings.ts";

/**
 * What the reader can do about a kind of item the index does not hold. Written for the person who
 * ran the command: what to connect or run, or that there is nothing to do. No roadmap names and no
 * names of Nimbus's own parts (a new user meets these lines in `nimbus wow`).
 */
const ENTITY_TYPE_REMEDIATIONS: Readonly<Record<string, string>> = Object.freeze({
  dashboard:
    "Dashboards come from a dashboard connector: connect Grafana, Looker, Metabase, Power BI, " +
    "Superset or Tableau with `nimbus connector auth <service>`, then sync.",
  data_model:
    "Data models come from a warehouse connector: connect Snowflake or Looker with " +
    "`nimbus connector auth <service>`, then sync.",
  upstream_refs:
    "Which data models a dashboard reads comes from a dashboard connector: connect Looker, " +
    "Power BI or Tableau with `nimbus connector auth <service>`, then sync.",
  incident:
    "Run `nimbus connector sync pagerduty`. Incidents indexed by an older version carry no " +
    "names of the people involved — `nimbus index rebody --service pagerduty` fetches them again.",
  error_issue:
    "Run `nimbus connector sync sentry`. Sentry issues indexed by an older version already " +
    "carry the data — `nimbus index regraph` rebuilds the links without syncing again.",
  alert:
    "Alerts come from an alerting connector such as Jira Service Management: connect it with " +
    "`nimbus connector auth <service>`, then sync.",
  pipeline_run:
    "Nimbus does not link CI pipelines to the code they build yet, so none can be listed. " +
    "Nothing to configure.",
});

/**
 * What a missing link means, by relation type, or by `type->target` where one relation type joins
 * different things. The fallback names the relation type, which is still a sentence about the
 * index. The old shared wording said every such link was "defined in the schema but not yet
 * emitted by the graph populator", which was also untrue for most of them: Nimbus records them,
 * this index just holds none.
 */
const MISSING_LINK_IN_WORDS: Readonly<Record<string, string>> = Object.freeze({
  reviewed: "Nothing in the index records who reviewed a pull request.",
  merged_as: "Nothing in the index links a pull request to the commit it was merged as.",
  mentions: "Nothing in the index records a message that mentions this.",
  affects: "Nothing in the index records that an incident led to a change.",
  "opened->issue": "Nothing in the index records who opened an issue.",
  "resolves->issue": "Nothing in the index links a pull request to an issue it resolves.",
  "resolves->incident": "Nothing in the index records who resolved an incident.",
  "assigned->error_issue": "Nothing in the index records who an error is assigned to.",
});

function missingLinkDetail(relationType: string, targetEntityType?: string): string {
  if (targetEntityType === undefined) {
    return (
      MISSING_LINK_IN_WORDS[relationType] ??
      `Nothing in the index records a \`${relationType}\` link yet.`
    );
  }
  return (
    MISSING_LINK_IN_WORDS[`${relationType}->${targetEntityType}`] ??
    `Nothing in the index records a \`${relationType}\` link to a \`${targetEntityType}\` yet.`
  );
}

export function remediationForEntityType(kind: string): string | undefined {
  return ENTITY_TYPE_REMEDIATIONS[kind];
}

export function detectEmptyIndex(db: Database): GapNote | null {
  const row = db.query("SELECT 1 AS n FROM item LIMIT 1").get() as { n?: number } | null;
  if (row !== null) return null;
  return {
    category: "empty_index",
    detail: "No items in the local index yet.",
    remediation: "Run `nimbus connector sync <service>` for at least one connector.",
  };
}

export function detectMissingConnector(db: Database, service: string): GapNote | null {
  if (isConnectorConnected(db, service)) return null;
  return {
    category: "missing_connector",
    detail: `Service \`${service}\` is not connected (no configured credential).`,
    remediation: `Run \`nimbus connector auth ${service}\` to register and sync.`,
  };
}

export function detectMissingEntityType(db: Database, type: string): GapNote | null {
  const row = db.query("SELECT 1 AS n FROM graph_entity WHERE type = ? LIMIT 1").get(type) as {
    n?: number;
  } | null;
  if (row !== null) return null;
  const remediation = remediationForEntityType(type);
  const note: GapNote = {
    category: "missing_entity_type",
    // The kind stays first, in backticks: `aggregateMissingEntityTypes` reads it from there.
    detail: `No \`${type}\` items in the index could be used here — 0 considered.`,
  };
  if (remediation !== undefined) note.remediation = remediation;
  return note;
}

export function detectMissingRelationEmit(
  db: Database,
  relationType: string,
  remediation?: string,
): GapNote | null {
  const row = db
    .query("SELECT 1 AS n FROM graph_relation WHERE type = ? LIMIT 1")
    .get(relationType) as { n?: number } | null;
  if (row !== null) return null;
  const note: GapNote = {
    category: "missing_relation_emit",
    detail: missingLinkDetail(relationType),
  };
  if (remediation !== undefined) note.remediation = remediation;
  return note;
}

/**
 * I-2: like `detectMissingRelationEmit`, but scoped to edges of `relationType`
 * whose TARGET is `targetEntityType`. `detectMissingRelationEmit` probes for
 * *any* `graph_relation` row of the given type, of any endpoint shape — and
 * `resolves` now has TWO emitters with different endpoint shapes
 * (`pr -> issue` from `syncPrGraph`, `person -> incident` from
 * `syncIncidentPersonEdges`), so that broad probe finds the unrelated edge and
 * the gap note for the lane that still has nothing goes silently missing.
 * Scoping to the endpoint the caller's lane actually reads keeps the two
 * independent.
 */
export function detectMissingRelationToEntityType(
  db: Database,
  relationType: string,
  targetEntityType: string,
  remediation?: string,
): GapNote | null {
  const row = db
    .query(
      `SELECT 1 AS n
         FROM graph_relation r
         JOIN graph_entity e ON e.id = r.to_id
        WHERE r.type = ? AND e.type = ?
        LIMIT 1`,
    )
    .get(relationType, targetEntityType) as { n?: number } | null;
  if (row !== null) return null;
  const note: GapNote = {
    category: "missing_relation_emit",
    detail: missingLinkDetail(relationType, targetEntityType),
  };
  if (remediation !== undefined) note.remediation = remediation;
  return note;
}

export function aggregateMissingEntityTypes(notes: GapNote[]): GapNote[] {
  const missing = notes.filter((n) => n.category === "missing_entity_type");
  if (missing.length < 2) return notes;
  const others = notes.filter((n) => n.category !== "missing_entity_type");
  const kinds = missing.map((n) => {
    const m = /`([^`]+)`/.exec(n.detail);
    return m?.[1] ?? "?";
  });
  const remediations = Array.from(new Set(missing.map((n) => n.remediation).filter(Boolean)));
  const kindList = kinds.map((k) => `\`${k}\``).join(" / ");
  const combined: GapNote = {
    category: "missing_entity_type",
    detail: `${missing.length} categories blocked: ${kindList}`,
  };
  if (remediations.length > 0) combined.remediation = remediations.join(" ");
  return [...others, combined];
}
