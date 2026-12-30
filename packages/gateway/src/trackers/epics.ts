/**
 * What an "epic" is for each tracker that has one: which `item` rows are epics, how a child issue
 * points back at its epic, what human reference is shown, and what pre-mortem says about that
 * tracker. Pure: no DB, no config, no network.
 *
 * Every SQL field is a FRAGMENT taking compile-time alias literals (`EpicAlias`), never caller data
 * (I9, the same rule as `prRepoExpr` in `agents/premortem.ts`). A statement keeps ONE SQL text with a
 * fragment interpolated, so two trackers' reads can never drift into two copies.
 *
 * THE KEY RULE: the JOIN key is always `epic.external_id`, read from the epic ROW inside SQL, never a
 * string passed from a brief. The DISPLAY key (`displayKeySql`) is only rendered.
 *
 * Census note: the metadata keys named here (`issue_type`, `parent_key`, `project_id`, `slug_id`)
 * live in fragments that are not SELECT-shaped literals, so `audit:lane-census` cannot see them.
 * `epics.writer-pins.test.ts` seeds rows through the REAL writers and pins that each key appears in
 * its writer's source.
 */

export type EpicTrackerId = "jira" | "linear" | "monday" | "azure_devops";

/** The only table aliases a fragment may name. */
export type EpicAlias = "item" | "epic" | "child";

export type EpicTracker = {
  readonly id: EpicTrackerId;
  /** `item.service` of this tracker's epics and children. */
  readonly service: EpicTrackerId;
  readonly epicNoun: "epic" | "project" | "parent item";
  /** "Jira epic": also the plural and the catalog description are built from it. */
  readonly label: string;
  /** A WHERE fragment: the row aliased `a` is an epic-shaped row of this tracker (carries its own `service` test). */
  isEpicSql(a: EpicAlias): string;
  /**
   * A fragment for a join against an `item epic` alias: the row aliased `child` is a child issue of
   * the epic aliased `epic`. It reads `epic.external_id`, never a caller-supplied key.
   */
  childOfSql(c: "child", e: "epic"): string;
  /** A SELECT-list expression for the HUMAN reference of the epic row aliased `a`; never a Linear UUID. */
  displayKeySql(a: EpicAlias): string;
  /** The remediation that widens this tracker's indexed history. */
  readonly reindexHint: string;
  /** A short example of a reference, and the longer phrase that asks the user for one. */
  readonly refExample: string;
  readonly refHint: string;
  noChildrenDetail(epicKey: string): string;
  noChildrenWithPrsDetail(epicKey: string, childCount: number): string;
  /** What a pre-mortem for this tracker covers, and what it does not. */
  readonly coverageStatement: string;
  /** Why theme confidence has a ceiling: what this tracker's connector does not index. */
  readonly themeCeilingNote: string;
};

function themeCeiling(tracker: "Jira" | "Linear" | "Azure DevOps"): string {
  return (
    `Theme confidence tops out at 0.86, not 1.0: ${tracker} ticket comments are not indexed, so ` +
    `a blocker argued out entirely in ${tracker === "Azure DevOps" ? "an" : "a"} ${tracker} comment ` +
    "thread is invisible to theme extraction."
  );
}

const JIRA_REINDEX = "nimbus index rebody --service jira --since <days>";

export const JIRA_TRACKER: EpicTracker = {
  id: "jira",
  service: "jira",
  epicNoun: "epic",
  label: "Jira epic",
  isEpicSql: (a) =>
    `${a}.service = 'jira' AND json_valid(${a}.metadata) AND json_extract(${a}.metadata, '$.issue_type') = 'Epic'`,
  childOfSql: (c, e) => `json_extract(${c}.metadata, '$.parent_key') = ${e}.external_id`,
  displayKeySql: (a) => `${a}.external_id`,
  reindexHint: JIRA_REINDEX,
  refExample: "`PROJ-120`",
  refHint: "a Jira epic key, e.g. `PROJ-120` or `jira:PROJ-120`",
  noChildrenDetail: (epicKey) =>
    `\`${epicKey}\` has no \`parent_key\` children in the index. This looks like a ` +
    "company-managed Jira project (`parent_key` is only populated for team-managed projects) " +
    "— pass `--service`, or re-run once child PRs land.",
  noChildrenWithPrsDetail: (epicKey, childCount) =>
    `\`${epicKey}\` has ${String(childCount)} child item(s), but none resolve to a merged ` +
    "pull request yet, so no affected service could be derived — pass `--service`, or re-run " +
    "once child PRs land.",
  coverageStatement:
    "Pre-mortem for a Jira epic traces only `parent_key`-linked children, which Jira populates " +
    "on team-managed projects only; a company-managed project's children cannot be traced the " +
    "same way, and a Jira epic is compared only with other Jira epics.",
  themeCeilingNote: themeCeiling("Jira"),
};

const LINEAR_REINDEX = "nimbus index rebody --service linear --since <days>";

export const LINEAR_TRACKER: EpicTracker = {
  id: "linear",
  service: "linear",
  epicNoun: "project",
  label: "Linear project",
  isEpicSql: (a) => `${a}.service = 'linear' AND ${a}.type = 'project'`,
  childOfSql: (c, e) =>
    `${c}.type = 'issue' AND json_extract(${c}.metadata, '$.project_id') = ${e}.external_id`,
  displayKeySql: (a) =>
    `COALESCE(CASE WHEN json_valid(${a}.metadata) THEN json_extract(${a}.metadata, '$.slug_id') END, ${a}.title)`,
  reindexHint: LINEAR_REINDEX,
  refExample: "`linear:<project>`",
  refHint: "a Linear project, e.g. `linear:<slug id>`",
  noChildrenDetail: (epicKey) =>
    `\`${epicKey}\` has no issues assigned to it in the index (Linear indexes issues updated in ` +
    `the last 30 days on a first sync; \`${LINEAR_REINDEX}\` widens that) — pass ` +
    "`--service`, or re-run once issues and their pull requests are indexed.",
  noChildrenWithPrsDetail: (epicKey, childCount) =>
    `\`${epicKey}\` has ${String(childCount)} issue(s), but none resolve to a merged pull ` +
    "request yet, so no affected service could be derived. An issue reaches a pull request only " +
    "when the pull request's title or opening text names the issue identifier (for example " +
    "ENG-123) and the pull request was indexed after the issue (`nimbus index regraph` re-links " +
    "earlier ones) — pass `--service`, or re-run once child PRs land.",
  coverageStatement:
    "Pre-mortem compares a Linear project only with other Linear projects. A project's issues " +
    "reach pull requests only when a pull request's title or opening text names the issue " +
    "identifier (for example ENG-123) and the pull request was indexed after the issue; team " +
    "keys of one letter, or lower-case identifiers, are not matched, and an identifier that " +
    "also exists in Jira can attach to the wrong tracker. Issues older than the sync window " +
    "are not indexed unless widened. Cycle time runs from the project's creation, not its " +
    "start date. Themes are keyed by repository and may come from either tracker's closed " +
    "work; cohort rates never blend trackers. Projects are listed whole every 30 minutes; a " +
    "capped listing (over 1,000 projects) indexes only part.",
  themeCeilingNote: themeCeiling("Linear"),
};

const MONDAY_REINDEX = "nimbus index rebody --service monday --since <days>";

const MONDAY_LINKS =
  "a pull request's title, or the first 512 characters of its text, holds the item's address " +
  "(https://<account>.monday.com/boards/<board>/pulses/<item>) and the pull request was stored " +
  "after the item (`nimbus index regraph` links earlier ones); a bare number never links";

/**
 * monday.com has no epic type: an item that has subitems stands for one. Whether it has any is read
 * from the rows that name it as their parent, since a count kept on the parent would lag.
 */
export const MONDAY_TRACKER: EpicTracker = {
  id: "monday",
  service: "monday",
  epicNoun: "parent item",
  label: "monday.com parent item",
  // The subquery names no outer column, so SQLite reads it once for a whole statement.
  isEpicSql: (a) =>
    `${a}.service = 'monday' AND ${a}.type = 'issue' AND ${a}.external_id IN (` +
    "SELECT CASE WHEN json_valid(sub.metadata) THEN json_extract(sub.metadata, '$.parent_key') END " +
    "FROM item sub WHERE sub.service = 'monday' AND sub.type = 'issue')",
  childOfSql: (c, e) => `json_extract(${c}.metadata, '$.parent_key') = ${e}.external_id`,
  displayKeySql: (a) => `'monday:' || ${a}.external_id`,
  reindexHint: MONDAY_REINDEX,
  refExample: "`monday:<item id>`",
  refHint: "a monday.com item that has subitems, e.g. `monday:<item id>`",
  noChildrenDetail: (epicKey) =>
    `\`${epicKey}\` has no subitems in the index (\`${MONDAY_REINDEX}\` widens what is indexed) — ` +
    "pass `--service`, or re-run once its subitems are indexed.",
  noChildrenWithPrsDetail: (epicKey, childCount) =>
    `\`${epicKey}\` has ${String(childCount)} subitem(s), but none resolve to a merged pull ` +
    `request yet, so no affected service could be derived. A subitem reaches one only when ${MONDAY_LINKS} ` +
    "— pass `--service`, or re-run once such pull requests are indexed.",
  coverageStatement:
    "Pre-mortem compares a monday.com item that has subitems only with other such monday.com " +
    `items. A subitem reaches a pull request only when ${MONDAY_LINKS}. A team that does not put ` +
    "the address in its pull requests gets no comparable work, and this is why. Items older than " +
    "the sync window are not indexed unless widened. Themes are keyed by repository and may come " +
    "from any tracker's closed work; cohort rates never blend trackers.",
  themeCeilingNote:
    "Theme confidence tops out at 0.86, not 1.0: only the latest five comments of a monday.com " +
    "item are indexed, so a blocker argued out earlier in its updates is invisible to theme " +
    "extraction.",
};

const AZURE_DEVOPS_REINDEX = "nimbus index rebody --service azure_devops --since <days>";

/**
 * Azure DevOps keeps a level between an epic and its stories (the feature), and pull requests name stories. So an
 * epic's children are the tickets directly below it and those one level further down, but not below an epic that
 * itself stands below it: those belong to that one.
 */
export const AZURE_DEVOPS_TRACKER: EpicTracker = {
  id: "azure_devops",
  service: "azure_devops",
  epicNoun: "epic",
  label: "Azure DevOps epic",
  isEpicSql: (a) =>
    `${a}.service = 'azure_devops' AND ${a}.type = 'issue' AND json_valid(${a}.metadata) ` +
    `AND json_extract(${a}.metadata, '$.issue_type') = 'Epic'`,
  // The ticket between is found by its key, from the child's side: a search for each child would be quadratic.
  childOfSql: (c, e) =>
    `${c}.type = 'issue' AND (json_extract(${c}.metadata, '$.parent_key') = ${e}.external_id OR EXISTS (` +
    `SELECT 1 FROM item mid WHERE mid.id = 'azure_devops:' || json_extract(${c}.metadata, '$.parent_key') ` +
    "AND CASE WHEN json_valid(mid.metadata) THEN " +
    `json_extract(mid.metadata, '$.parent_key') = ${e}.external_id ` +
    "AND COALESCE(json_extract(mid.metadata, '$.issue_type'), '') <> 'Epic' END))",
  displayKeySql: (a) => `'AB#' || ${a}.external_id`,
  reindexHint: AZURE_DEVOPS_REINDEX,
  refExample: "`AB#120`",
  refHint: "the number of an Azure DevOps epic, e.g. `AB#120` or `azure_devops:120`",
  noChildrenDetail: (epicKey) =>
    `\`${epicKey}\` has no tickets below it in the index (Azure DevOps indexes tickets changed in the ` +
    `last 30 days on a first sync; \`${AZURE_DEVOPS_REINDEX}\` widens that) — pass \`--service\`, or ` +
    "re-run once its tickets are indexed.",
  noChildrenWithPrsDetail: (epicKey, childCount) =>
    `\`${epicKey}\` has ${String(childCount)} ticket(s) below it, but none resolve to a merged pull ` +
    "request yet, so no affected service could be derived. A ticket reaches one that Azure DevOps " +
    "lists it on, or whose title or opening text names it as `AB#<number>`; the pull request must be " +
    "indexed after the ticket (`nimbus index regraph` re-links earlier ones) — pass `--service`, or " +
    "re-run once such pull requests are indexed.",
  coverageStatement:
    "Pre-mortem compares an Azure DevOps epic only with other Azure DevOps epics (tickets of the type " +
    "`Epic`), and reads the tickets directly below it and one level further down. A ticket reaches a " +
    "pull request that Azure DevOps lists it on, or whose title or opening text names it as " +
    "`AB#<number>`, and only one that was indexed after the ticket. Tickets older than the sync window are not " +
    "indexed unless widened. Themes are keyed by repository and may come from any tracker's closed " +
    "work; cohort rates never blend trackers.",
  themeCeilingNote: themeCeiling("Azure DevOps"),
};
