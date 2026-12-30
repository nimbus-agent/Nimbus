# Phase 4 Subsystems

Part of [Nimbus Architecture](../architecture.md).

These subsystems arrived in Phase 4 (Presence), which is ✅ complete. They extend the existing architecture without replacing it — all Phase 4 clients connect over the existing IPC socket; no new Gateway protocol is required.

## Model Router (Local LLM)

The Model Router is assembled with the Gateway platform services and exposed to the Engine and the `llm.*` IPC namespace. It selects a **route** for each invocation — a `(provider, model)` pair, not a provider alone — based on task type, config-driven priority, and per-route availability.

`LlmRouter` keys its registry on `routeId` (`"<providerId>/<modelName>"`, e.g. `"ollama/qwen3:8b"`), not on the provider vendor id. A provider vendor id (`ProviderId`, an open string — `"ollama"`, `"llamacpp"`, and, for the cloud vendors, values like `"gemini"`/`"anthropic"`) can back several routes at once: `[llm.local.<name>]` config entries let one Ollama daemon serve multiple named models (`ollama/qwen3:8b` and `ollama/gemma3:12b` side by side), each tracked as an independent route with its own availability. This replaced an earlier design where the router keyed on a closed, three-member provider-kind union (`"ollama" | "llamacpp" | "remote"`) and could hold at most one provider per kind — registering a second model under an already-used kind silently evicted the first.

Route selection walks an ordered list — an optional explicit `[llm].route_priority` prefix, then every other route ordered by `prefer_local` — filtering out routes that fail `enforce_air_gap`, the reasoning capability floor (`min_reasoning_params`), or a live per-route availability probe (the daemon must be reachable **and** report the route's specific model; a shared daemon missing one of its two configured models fails only that route, not the sibling sharing its process).

**Failover is disclosed and named.** When `prefer_local` is set and a route ahead of the answering one was down (daemon unreachable, model not pulled, key missing) or failed mid-call with a transport error, `LlmRouter.generate` moves on to the next route and records what it passed over (`failover` on the result, `llm/route-failover.ts`). The ask then says so in one `Note: LLM fallback — …` line, streamed and in the reply (the classifier-only plan path appends the same line), naming the providers that were down and the route that answered, and flagging when the prompt left the machine; `nimbus explain last` records the answering route with `fallback` and which routes were passed over. A remote answer still goes through the ledgered provider (I29, one `model` row per outbound attempt) and `enforce_air_gap` still removes remote routes from the walk. When no route can answer, the error names each provider (`no LLM route is available: ollama (qwen3:14b) unreachable; gemini (gemini-3.5-flash) not configured (no API key)`, or `remote route … blocked by air-gap mode`); the old "check your network connection" text appears only when nothing says which provider failed. Local providers (`ollama`, `llamacpp`) classify a connection failure as transport so a daemon that dies after its availability probe also fails over.

| Task | Default backend | Air-gapped mode |
|---|---|---|
| Intent classification | Remote classifier when an API key is available; local indexed-context fallback for open-ended `ask` when it is not | Local only |
| Open-ended `nimbus ask` answers | Local (Ollama/llama.cpp) when `prefer_local = true`; remote Mastra agent otherwise | Local |
| Task planning + multi-step actions | Remote (the enabled `[llm.remote.<vendor>]` model) for Mastra tool use | Local indexed-context answer only |
| Response summarization | Local if preferred; remote otherwise | Local |

**Supported backends:**

| Backend | Discovery | `nimbus.toml` key |
|---|---|---|
| Ollama | Default `http://127.0.0.1:11434` | `[llm].local_model`, or one or more `[llm.local.<name>]` entries, set to a pulled Ollama model name; `prefer_local = true` to route to it |
| llama.cpp (GGUF) | `llama-server` HTTP endpoint, default `http://127.0.0.1:8080` | `[llm].llamacpp_server_path` stores the HTTP base URL, not the binary path |

**Cloud routes ship too, as of 2026-08-28 (S2 slice 2b).** `packages/gateway/src/llm/` carries four cloud adapters alongside the two local ones — Anthropic, OpenAI, Gemini and xAI — each behind a default-off per-vendor `[llm.remote.<vendor>] enabled` opt-in whose `model` names the route. **The key is read from the Vault and never from the environment**, so no environment variable can enable a vendor the owner did not name in `nimbus.toml`; a stored key alone does nothing. They are omitted from the backend table above because they are not discovered — there is no endpoint to probe, only a credential to hold. A registered non-local route is wrapped by `wrapLedgeredProvider` at `LlmRegistry.addRoute`, so it appends one `model`-class `egress_ledger` row before every generate (`I29`); locality is derived from `provider.isLocal` (`I34`), never from the vendor id.

Model lifecycle (list, pull, load, unload, status) is managed via the `llm.*` IPC method namespace. `llm.status` returns each registered route, bar an unasked-for llama.cpp one with no server, (`routeId`, `providerId`, `modelName`, `isLocal`, `available`, `reason`, and an optional `contextWindow`) with its own live availability — not a single per-task decision. `llm.getRouterStatus` is kept for the older per-task-type decision payload (`{ decisions: {...} }`, one entry per `LlmTaskType`) that predates the route list; the two shapes have diverged and are not interchangeable. `llm.listModels`, `llm.pullModel`, `llm.loadModel`, `llm.unloadModel`, and `llm.setDefault` round out the namespace. Listing, pulling, loading and unloading reach a *server*, not a route: two routes on one Ollama (every default install has two) count as one, through `LlmProvider.serverKey`. Loading and unloading exist for Ollama only (`llm/ollama-memory.ts`); every other provider refuses, because its own server decides what stays in memory. An unload succeeds only once Ollama no longer lists the model, and a load that outlasts the 20 s answer ends in a notification. None of these calls carries a prompt, so none is ledgered. The router dispatches to a resolved route's provider or falls back per the priority walk above; it never calls an LLM provider API directly.

## Watchers

The watcher engine evaluates conditions after each sync. A fire is recorded and raises a notification, and with `[watcher.chatops]` on also a Slack notice; it runs no workflow. Each watcher has a `condition_type`, a `condition_json` payload carrying a `filter` (empty means every service), and an optional `graph_predicate_json` that narrows evaluation using the Phase 3 relationship graph substrate.

`filter` has two independent dimensions, easy to conflate and conflated by an earlier version of this doc: `filter.service` matches the indexed item's `item.service` column — the syncable connector id (`pagerduty`, or a deployment's CI-provider slug like `github-actions`) — while `filter.affectedService` matches `graph_entity.metadata.affectedService`, the DORA `[ci.service.<id>]` / `[metrics.dora.<id>]` config id the event is actually *about*, written by `syncTimelineEventGraph` (`graph/graph-populator/incident-sync.ts`) for `incident` and `deployment` graph entities. The two compose (a watcher may set both; both must match), and only a `condition_type` whose kind carries a timeline entity — `incident_opened` and `deploy_failed` — supports `filter.affectedService`; see `watcher.create`'s validation below.

| `condition_type` | Fires on | Coverage |
| --- | --- | --- |
| `alert_fired` | an indexed item of type `alert` | Jira Service Management alerts (`jira:alert`, since 2026-11-12) and the alerts of Prometheus (`prometheus:alert`, since 2026-12-29), Grafana (`grafana:alert`), Datadog (`datadog:alert`) and CloudWatch (`cloudwatch:alert`, all three since 2026-12-30) that are neither closed nor muted, of any severity; no other bundled connector indexes `alert` |
| `incident_opened` | an indexed item of type `incident` whose `metadata.status` is `triggered` | PagerDuty — the status narrowing is what keeps the condition faithful to its name, because `pagerduty-sync.ts` fetches `/incidents` unfiltered and re-indexes an incident on every `updated_at` change, so an acknowledgement or a resolution otherwise looks identical to an opening |
| `deploy_failed` | an indexed item of type `deployment` whose `metadata.conclusion` is `failure` | CI-annotated deployments (`POST /v1/deployments`) only — Vercel records its outcome under `metadata.state`, and Prefect indexes deployment definitions with no outcome |

`watcher.create` rejects any other `condition_type` with `-32602`, so a watcher that the engine
could never evaluate cannot be created. It also rejects a `condition_json` that declares a
`filter.affectedService` on a `condition_type` whose kind has no timeline graph entity to match
it against — `alert_fired` today, since `incident_opened` and `deploy_failed` both support the
filter. Since 2026-12-25 it also refuses a condition that is not JSON or has no `filter` object, a
`filter.service` or `filter.affectedService` that is not text, a graph predicate that does not parse,
and an `actionType` other than `notify` (`automation/watcher-definition.ts`
`watcherDefinitionProblem`). Watchers saved earlier are left as they are.

**Coverage limits of the conditions above.** A condition being evaluable is not the same as it
firing on every qualifying event, and these limits are known:

- **`incident_opened` misses an incident indexed without a status.** The predicate matches only an
  incident whose indexed `metadata.status` is exactly `triggered`. `pagerduty-sync.ts` writes
  `metadata.status = status ?? null`, so if PagerDuty's API omits `status` for a row, or returns a
  non-string, the incident is indexed with `metadata.status = null` and this condition never fires
  for it — not on open, not ever. Widening the predicate to also match a null status was
  considered and rejected: that would re-admit the resolution-firing bug the `triggered` narrowing
  above exists to fix, for precisely the rows whose state is unknown. Fail-closed here is
  intentional.
- **A watcher looks at what arrived, not at what is new by its own time (V126).** Every new or
  changed item gets the next number in `item_arrival`, from triggers on `item`; a re-sync that changes
  nothing gives none. A watcher keeps the last number it has looked at (`watcher.arrival_seq`), moved
  only by a pass that was in its scope. An incident that arrives behind another connector's sync, or a
  deployment whose failure is reported long after its start, therefore still fires.
  `watcher_fired_item` holds what it fired for, so one event seen twice at the same time of its own
  fires once.
- **Old events are silent.** An item older than the watcher, or whose own time is more than 7 days ago
  when it arrives (`WATCHER_MAX_EVENT_AGE_MS`), never fires, so a new connector does not announce its
  history. A new or resumed watcher starts at the newest item.
- **Some service-filtered `deploy_failed` watchers are startup-only.** For deployments,
  `item.service` is the annotation `provider` value. The engine skips a watcher whose `filter.service`
  is not the id of the service that just synced, and no sync reports `github-actions` (the connector
  is `github_actions`) or `other`, so such a watcher is reached only by the startup catch-up pass;
  `gitlab`, `jenkins`, `circleci` and `bitbucket` are reached after that connector's sync. A
  watcher with an empty `filter` (`{}`) is unaffected and works normally.
- **`deploy_failed`'s `filter.affectedService` needs the deployment's graph entity.** Both
  annotation doors (HTTP and RPC) graph a CI-annotated deployment once it is committed
  (`deployment/graph-annotated.ts`), and `syncTimelineEventGraph` writes its
  `metadata.affectedService`. That step fails soft:
  a deployment it could not graph matches only after `nimbus index regraph`.

### Graph-aware watcher example (Phase 4 §2)

A watcher can additionally reference the relationship graph to narrow when it
fires. For example, "tell me about PagerDuty incidents *assigned to me*" (`externalId` is the person's id
in the index, as `nimbus people search` prints it):

```json
{
  "condition_type": "incident_opened",
  "condition_json": { "filter": { "service": "pagerduty" } },
  "graph_predicate_json": {
    "relation": "owned_by",
    "target": { "type": "person", "externalId": "3fa2c1d0-…" }
  }
}
```

Logical relation kinds map to concrete `graph_relation.type` edges:

- `owned_by`      → person → item via `assigned` | `authored` | `opened` | `posted`
- `upstream_of`   → item → target via `belongs_to` / `targets` / `in_repo` / `defined_in` / `depends_on`
- `downstream_of` → target → item via the same set (direction reversed)

**Only `owned_by` on `incident_opened` can match today.** Of the three watched item types only an incident has a
person (`assigned`, below), and none has an edge of the second set. `watcher.listCandidateRelations`, which fills the
desktop form, therefore lists `owned_by` alone (since 2026-12-29); the other two are still parsed, so a stored watcher
keeps its predicate. The predicate is applied to every item that arrived, before the limit of five a fire holds, and a
person is looked up through `people/person-store.ts` `currentPersonId`, so a predicate that names a person who was
merged into another still works (since 2026-12-28; before, the item was looked up by its id at the service, so no
predicate could match).

The feature is gated by `[automation].graph_conditions = true` in `nimbus.toml`
(default enabled for v0.1.0).

**Person → incident attribution (S1, 2026-08-14).** `graph/graph-populator.ts`'s
`syncIncidentPersonEdges` emits two further `graph_relation.type` edges from a
PagerDuty incident's indexed `metadata.assignee_emails[]` / `metadata.resolved_by_email`:
`person --assigned--> incident` (one edge per resolvable assignee) and
`person --resolves--> incident` (the actor who moved the incident to `resolved`).
`resolves` is a `CROSS_ITEM_RELATION_TYPES` member and is retired on the incident's
own incoming side (`clearIncomingRelationsOfType`) so a re-sync or re-open never
leaves a stale edge; a service-type actor (auto-ack/auto-resolve) attributes to
nobody without counting as a loss. `resolves` is read by `nimbus catchup`,
`nimbus expert`'s `subIncidentResolved` lane, and `nimbus negotiate`'s incidents
lane. `assigned` is read by that lane, by the watcher relation `owned_by` above and, with
`resolves`, by `nimbus standup` and `nimbus oncall`. A watcher cannot filter on `resolves`.

Beside it, `syncErrorIssueGraph` emits `person --assigned--> error_issue` from a
Sentry error issue's stored `metadata.assignedTo` actor (a `type: "user"` actor with
a usable email only — a team actor attributes to nobody). `assigned` is not a
`CROSS_ITEM_RELATION_TYPES` member here; `syncErrorIssueGraph`'s own generic
`clearRelationsTouchingEntity` call retires the edge on re-assignment instead. Because
the source data was already stored in `item.metadata` before this edge existed, the
edge is rebuildable from stored rows alone — `nimbus index regraph` backfills it for
every already-indexed Sentry issue with no re-sync. Also read only by `negotiate`'s
incidents lane, as its own line (`errorIssuesAssigned`), never summed into the
PagerDuty incident counts above.
