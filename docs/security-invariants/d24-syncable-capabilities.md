# D24 — a syncable reaches credentials and the index only through capabilities

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Not an invariant of its own; a static rule serving I9, I14 and non-negotiable #3.**

**Statement:** `SyncContext` — what a connector's `sync()` receives — carries no `vault` and no `db`
handle. It carries a scoped capability set instead: `getSecret` resolves `<serviceId>.<key>` for the
CALLING service only, `getSharedSecret` reads a named shared family behind an explicit four-entry
grant, `accessToken` resolves that service's OAuth token from a registry, and the index operations
(`upsertItem`, `resolvePerson`, `deleteItem`, the two batch writers, …) route to the same gateway
functions they always did. The gateway-side `SyncRuntimeContext` still holds the handles, because
something has to mint a capability; only `platform/assemble.ts` and `sync/scheduler.ts` see it.

**Why:** before this, any of ~90 connectors could read any other connector's credentials and write
any table. `jira-sync.ts` could call `ctx.vault.get("slack.token")` and nothing would notice. The
narrowing makes that a compile error, and D24 makes it a static error too, because a cast
(`as unknown as SyncContext`) defeats the compiler — that was the one site in a 122-file migration
the type system could not catch.

**Wired at:** `sync/sync-capabilities.ts` (the only file holding handles, and the rule's sole
functional exemption); bound per service in `sync/scheduler.ts` `contextForService`, which both
`runJob` and `syncContextFor` route through so the two cannot diverge.

**Anti-patterns:**

- Adding `vault` or `db` back "just for one connector". The capability set exists so that the
  answer is a named method the gateway implements, not a handle.
- A raw-SQL escape hatch on the context. Considered and rejected: I9's bound parameters and I14's
  `dbRun` are enforced by *what the gateway will execute*, and arbitrary SQL hands that judgement to
  the caller. Two connectors were issuing their own `SELECT`s; both became named operations
  (`countItems`, `itemExists`) with no loss.
- Overriding `depth` or `resolveServiceId` on a context after building it. The capability closes
  over them, so `{ ...ctx, depth: "metadata_only" }` produces a context whose field and whose
  `upsertItem` disagree — and the field loses. Build them together; `syncTestContext` takes both.

**Phase 10 MB1 extension, rule `work-snapshot-confined`** (`checkWorkSnapshotConfinement`). The
morning briefing's "my open work" snapshot is a table, `work_snapshot` (V91), that a syncable fills
through the `replaceWorkSnapshot` capability and nothing else may write. A write verb on the table
(`INSERT`, `INSERT OR ...`, `REPLACE INTO`, `DELETE FROM`, `UPDATE`, `DROP TABLE`, `ALTER TABLE`, in
any quoting, over comment-stripped source with strings kept, across line breaks) may appear only in
`index/work-snapshot-store.ts` and the DDL file `index/work-snapshot-v91-sql.ts`, and the store's
writer `replaceWorkSnapshotRows` may be named only by the store and `sync/sync-capabilities.ts`.
Reads are unrestricted (the briefing reads the table). Phase 10 MB2b adds one more capability member in the same class, `replaceItemSet` (`index/item-set-store.ts`): it binds the calling service (never a parameter), names only the types `REPLACE_ITEM_SET_TYPES` lists for it (`event` for `google_calendar` and `outlook`; `oncall_shift` for `pagerduty` and `jira`, MB3; later `cost_recommendation` for `vantage`, `project` for `linear`, `catalog_entity` for `backstage`, the flag-tool segment, environment, experiment and feature-flag sets, `finding` for `trivy`, Phase 12 slice 3, `code_issue` and `security_hotspot` for `sonarqube`, 2026-12-26, only rows stored as open, `code_import` for `filesystem`, slice 6, pruned per root with `externalIdPrefix`, and `code_symbol` for `filesystem`, 2026-12-21, replaced per re-read file and swept per root after a complete walk, matched on metadata `file`), deletes through the same path `deleteItem` uses in one transaction, can only NARROW its candidate set (the `metadataIn` / `metadataNotIn` options, added for Trivy's per-repository replace and orphan sweep, narrow too; a row whose metadata does not parse is never a candidate), and is refused to a local-only syncable unless `REPLACE_ITEM_SET_TYPES` lists that service (`trivy` and `filesystem` today); no new static rule, since no syncable reaches `ctx.db`. The `sync` egress class of I29 covers the calendar fetches (`www.googleapis.com` for Google Calendar, which is its own consent and resolves only its own key, and the Graph `calendarView/delta` request) under the scheduler's per-run row. The `work_snapshot` capability is the real defense: it binds
the calling service (never a parameter), resolves external ids only among that service's items,
refuses every service but `jira`, `linear`, `monday`, `azure_devops` and `github` (an extension syncable is built through the
same function; a local-only syncable gets a refusal), and runs one transaction. The two anchors
(the store and the capability) are in `RULE_ANCHORS`, so a rename fails the scan instead of leaving
the rule passing over nothing. Stated bounds: a text scan, so a dynamically composed table name
evades it (as D33(b)); `iterateGlob` skips `-sql.ts` files, so the real scan never visits the DDL
file (it stays in the allow-list for the synthetic fixtures); no invariant is added or retired.

**Warehouse schema diff extension, rule `schema-history-confined`** (`checkSchemaHistoryConfinement`). The
column-set history `schema_history` (V108) behind the Data Incident Brief's schema changes is written only
by `index/schema-history.ts` (and its DDL file `index/schema-history-v108-sql.ts`): a write verb on the
table (the same verbs, quoting and line-break forms as `work-snapshot-confined`) anywhere else is a
violation. Its three mutators are named only where they belong: `recordSchemaObservation` by the store and
`index/item-write-tracking.ts` (the upsert's own transaction, so an observation is recorded only from an
item the sync wrote), `deleteSchemaHistoryForService` by the store and `index/item-store.ts`
(`deleteAllItemsForService`, rule `service-erasure` below), and `pruneSchemaHistory` by the store and
`index/schema-history-retention.ts`. Reads are unrestricted (`index/schema-diff.ts` reads for the incident
lane). The completeness rule is the point: an observation whose column list the sync could not prove is
stored with no columns and is never diffed, so a column the sync failed to see is never reported dropped.
The store is in `RULE_ANCHORS`. Stated bounds: a text scan, so a dynamically composed table name evades it
(as D33(b)); `iterateGlob` skips `-sql.ts` files, so the real scan never visits the DDL file; no invariant
is added or retired.

**Phase 8 S1b extension, rule `repo-file-confined`** (`checkRepoFileConfinement`). The fetched repository files `repo_file` (V111) are written only by `servicecatalog/repo-file-store.ts` (and its DDL file `index/repo-file-v111-sql.ts`): a write verb on the table anywhere else in the scanned files (`packages/gateway/src/`, test files and test helpers excluded) is a violation, and the store's two sync mutators (`recordRepoFiles`, `pruneRepoFilesExcept`) may be named only in the store and in `sync/repo-file-capabilities.ts`, which binds them to the GitHub and GitLab syncs' own repositories (`recordOwnRepoFiles`, `pruneUnboundRepoFiles`). The third mutator, `deleteRepoFilesForProvider`, deletes one provider's rows and is called only by `index/item-store.ts` (`deleteAllItemsForService`, rule `service-erasure` below). Stated bound: a text scan, so a dynamically composed table name evades it.

**Phase 7 Cost Pack extension, rule `cost-line-confined`** (`checkCostLineConfinement`). The normalised
cost lines `cost_line` and their import ledger `cost_import` (V109) are written only by
`finops/cost-line-store.ts` (and its DDL file `index/cost-line-v109-sql.ts`): a write verb on either table
(the same verbs, quoting and line-break forms as `work-snapshot-confined`, plus `DROP TABLE IF EXISTS`)
anywhere else is a violation. Its mutators are named only where they belong: `replaceCostLines`,
`deleteCostImport` and `recordCostImport` by the store and `finops/cost-import.ts` (the owner's import,
which replaces a tuple's lines on exactly the days a file covers, records the import and reports the
file's totals),
and, since Phase 7 slice 5, `replaceCostLines` also by `finops/cost-sync-intake.ts`, whose
`ingestSyncedCostLines` is named only there and in `sync/cost-sync-capabilities.ts` (since slice 8; the
cost capabilities moved there from `sync/sync-capabilities.ts`, which spreads them in): a syncable writes cost
lines only through the `replaceCostLinesForMonth` capability, which binds the line `source` to the syncable's
own service id (never a parameter), is granted only to the cost-sync services (`github_billing`; since slice 6
`openai_billing` and `anthropic_billing`; since slice 8 `gitlab_billing`; since slice 9 `bitbucket_billing`; since slice 10 `jenkins_billing`; since slice 11a `aws_billing`; since slice 12a `azure_billing`; since slice 13 `gcp_billing`; since Phase 8 S4a `bigquery_jobs`, since S4b `snowflake_usage` and since S4c `databricks_usage`, whose quantity-only lines no cost view reads; since S5a-4a `cloudhealth` and since S5a-4b `flexera`, cost platforms whose priced lines the view's aggregator overlap rule sets aside wherever a raw source covers the provider; since S5a-1 `cloud_carbon_footprint` and since S5a-2 `climatiq`, whose quantity-only kgCO2e lines no cost view reads (`CARBON_SOURCES`); since S5a-3 the owner's Watershed import `finops/watershed-import.ts`, which like `finops/cost-import.ts` may name `replaceCostLines`, `recordCostImport` and `deleteCostImport`; Climatiq alone may also call the read-only `readCostViewSpendForMonth`, named only in its capability file, `finops/cost-spend-read.ts` and `connectors/climatiq-sync.ts`), refuses a line of any other source,
provider, billing account or month, and replaces exactly that month's UTC days (to today for the current
month) plus the charge days of the lines it was given that fall outside the month but inside the same billing
period (a late credit dated before the period; never a day after today, which is refused), so a sync can neither write nor clear another source's lines; it writes no `cost_import` row (that
ledger is the owner's file imports). Since slice 8 the same services hold two more bound capabilities:
`readOwnCostLinesForMonth` (read only: its own lines of one account and month, what GitLab's daily delta builds
on) and `repriceOwnCostLines`, which prices the service's OWN stored lines again from their V110
`consumed_quantity` and `rate_key` tag when the owner changed a rate or the currency (no API call). The
re-price is a mutator: `repriceCostLines` is named only by the store and the intake, whose
`repriceSyncedCostLines` is named only there and in `sync/cost-sync-capabilities.ts`; it rewrites each
(provider, account, period) through `replaceCostLines` in one transaction, so the grain (which holds the
currency) is recomputed and a failure leaves every line as it was;
`deleteCostLinesBySource` by the store and `index/item-store.ts` (`deleteAllItemsForService`, rule `service-erasure`
below), and `pruneCostLinesBefore` by the store and `finops/cost-retention.ts`. Reads are unrestricted.
The point is reconciliation: every stored line came from an import or sync whose totals were reported, so
no other module can add, change or drop a line around them. The store is in `RULE_ANCHORS`. Stated bounds:
a text scan, so a dynamically composed table name evades it (as D33(b)); `iterateGlob` skips `-sql.ts`
files, so the real scan never visits the DDL file; no invariant is added or retired.

**Phase 10 MB4 extension, rule `chat-read-marker-confined`** (`checkChatReadMarkerConfinement`). The
Slack read-marker table `chat_read_marker` (V92) is filled by a syncable only through the
`setChatReadMarkers` capability. A write verb on the table (the same verbs, quoting and line-break
forms as `work-snapshot-confined`) may appear only in `index/chat-read-marker-store.ts` and the DDL
file `index/chat-read-marker-v92-sql.ts`; the store's upsert `setChatReadMarkerRows` may be named only
by the store and `sync/sync-capabilities.ts`, and its removal `deleteChatReadMarkersForService` only by
the store and `index/service-erasure.ts` (rule `service-erasure` below). The capability binds the calling service (never a parameter), refuses every
service but `slack`, runs one transaction, and its optional prune deletes only this service's rows.
Reads are unrestricted (the briefing reads the table). The store is in `RULE_ANCHORS`. Stated bounds: a
text scan, so a dynamically composed table name evades it (as D33(b)); `iterateGlob` skips `-sql.ts`
files, so the real scan never visits the DDL file; the marker pass is a `sync`-class fetch under the
run's existing I29 row (`conversations.info`, `auth.test`), so I29's `sync` text is unchanged; no
invariant is added or retired.

**One list for an owner erasure, rule `service-erasure`** (`checkServiceErasure`, in
`scripts/structure-audit/invariants/service-erasure.ts`). What the index holds about a service goes away in two ways:
`nimbus connector remove` (`LocalIndex.removeConnectorIndexData`, which an extension's removal also uses) and
`nimbus data delete` (`runDataDelete`). Both call `eraseServiceRows` (`index/service-erasure.ts`), which deletes the
items with all that hangs on them (`deleteAllItemsForService`), the read markers, the incident records, the blame
lines with the ownership worked out from them, the sync state, and then the people no other service knows and every
graph node it wrote (`graph/service-nodes.ts`; a repository that a local folder tracks and a data model that another
service's dashboard refers to stay, by their key). The rule fails when either path stops calling it, when it stops
calling `deleteAllItemsForService`, and when anything else names that function or has a `DELETE FROM item WHERE
service` of its own.
Until 2026-12-28 each path kept a list of its own, and each missed something: `data delete` left people and graph
nodes, `connector remove` left the blame lines, and both left the graph nodes of commits, folders, packages and code
symbols. `index/service-erasure.test.ts` runs both over a database with a row in every table that names a service, and
fails for a table that keeps its row and is not listed there with the reason; `graph/service-nodes.test.ts` erases an
item of every type that fills the graph and expects an empty graph. Stated bound: a table that points at an item or a
person without naming the service is not found that way;
the audit log, session memory, glossary, decisions, shares and backups are not erased (still open, P3 and P4 in
`docs/audits/2026-10-19-code-audit.md`). No invariant is added or retired.

**Known bound:** the rule is textual, so it cannot distinguish a syncable's `ctx` from an
identically-named parameter of another type. `connectors/connector-write-transport.ts` is exempted
for exactly that reason — its `ctx` is a `ConnectorWriteContext`, the executor's own write path.
