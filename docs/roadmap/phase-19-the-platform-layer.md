# Phase 19 — The Platform Layer

<a id="phase-16--the-platform-layer"></a>

<a id="phase-16-the-platform-layer"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 16, with the former Phase 29, The Team Server, folded in)*

**Goal:** Turn Nimbus from a personal agent each engineer configures individually into a **team operating system** a platform engineer curates **once** and rolls out to the whole team — connectors, automations, conventions, and golden paths reconciled to every Gateway, plus a lead's-eye view of team health no dashboard shows. No relay server, no surveillance, no surrender of local sovereignty.

> **Composes-with Phase 6** (federation channel, Team Vault, org policy engine, shared namespaces) and **Phase 8** (service catalog, automation-template library, ownership graph). Phase 19 is the *distribution + curation* layer those phases lacked.

## Dependencies

- Phase 6 federation + Team Vault + org policy engine + shared namespaces
- Phase 8 service catalog + automation-template library + ownership graph
- Phase 4 multi-agent + LLM router (the `onboard` / `risk` built-ins)
- Phase 10 scheduled workflows (the ROI report + huddle); standing approvals (W4 templates)
- Phase 3 relationship graph + tamper-evident audit log (the W3 lead-intelligence built-ins run on these alone — see the W3 note)

## Non-negotiable guardrails

- Team config repo holds **references to vault keys, never secrets**; the Gateway scans the baseline on every apply/reconcile and refuses literal secrets (defense in depth beyond the team's CI).
- The team baseline is **Ed25519-signed** (reuses the `I16` machinery); `nimbus apply`/reconcile verify against the team key (via the Phase 6 Team Vault trust anchor) before applying — a compromised git host cannot push malicious config to the fleet.
- `nimbus apply` is HITL-gated with a preview. **Reconcile boundary:** unattended reconcile applies only enforcement policy + read-only config; anything adding a write-capable surface (write-action watcher, workflow, skill pack, standing-approval template) requires a preview even on reconcile.
- **New invariant proposal — team skill packs cannot loosen HITL** (they may tighten, never remove an action from `HITL_REQUIRED` or auto-approve; rejected at load if they try). Lands as a full invariant triple when W2 is built.
- Radar / ROI / fleet views are **aggregate, risk-framed, opt-in** — they name services/areas at risk and config/health state, never rank or surveil individuals.
- **Offline is normal:** a Gateway runs fully on its last-applied baseline; a standing rule that expires offline fails safe to HITL, never locking the agent out.

## Wave 1 — Fleet Foundation *(distribution substrate)*

- [ ] **`nimbus.team.toml` + team config repo** — declarative, version-controlled team baseline (connectors as vault-key references, sync intervals/depths, watchers, workflows, automation templates, dashboard presets, model-policy defaults, policy pointer).
- [ ] **Signed team baseline** — `nimbus team sign`; verified on every apply/reconcile; unsigned/mis-signed refused. *(Built on by [Phase 19](#team-server).)*
- [ ] **`nimbus apply` + reconciliation loop** — verify signature → diff → preview → HITL apply; idempotent; reconcile boundary (above) enforced.
- [ ] **`nimbus team join <repo>`** — one-command onboarding: clone → apply config → auth only the connectors needing per-user identity (Team-Vault service accounts need none); creds land in the local/Team Vault, never the repo. *(Built on by [Phase 19](#team-server).)*
- [ ] **`nimbus team leave`** — clean detach: stop reconcile, revoke federation grants, remove team-applied content; auditable.
- [ ] **Layered precedence** — `team baseline → profile → user overrides`, org policy as a hard ceiling; `nimbus config explain <path>` *(shipped 2026-10-22; the team baseline layer is not built)*.
- [ ] **Secrets discipline (defense in depth)** — team CI contract test **and** Gateway-side payload scan refusing literal secrets.
- [ ] **Team-server tier** — `nimbus serve --team`: the team server (absorbs the former Phase 29, The Team Server, 2026-11-26; see [Team server](#team-server) below): always-on team Gateway (shared namespaces + Team Vault anchor + reconcile source) without enterprise Helm; the on-ramp to Phase 20. *(Given spine slot S5 and its missing rows by Phase 29 (now Phase 19), 2026-11-12; S5 was removed 2026-11-26.)*
- [ ] **Docker image** — official `ghcr.io/nimbus/gateway` image; multi-arch (amd64/arm64); configurable via env vars and mounted `nimbus.toml` *(Merged from Phase 29 (now Phase 19)'s *Service artifacts*, 2026-11-26: a compose file and a service unit ship beside the image, each release's artifacts exercised by an install smoke test.)* *(moved from Phase 20, 2026-11-26: the team server ships them)*
- [ ] **Helm chart** — `nimbus/gateway` Helm chart for Kubernetes; namespace isolation, persistent volume for SQLite, external Vault backend (HashiCorp Vault), RBAC, NetworkPolicy *(the install smoke test of *Service artifacts* covers it too.)* *(moved from Phase 20, 2026-11-26: the team server ships them)*
- [ ] **Overlay-mesh federation** — federation over a user-run WireGuard/Tailscale overlay, not just same-LAN mDNS; **no Nimbus relay**.
- [ ] **Fleet health view** — `nimbus team fleet`: config version + reconcile/drift state + reachability across the team (no index content; aggregate; opt-in).
- [ ] **Staged / canary config rollout** + **fleet rollback** (`nimbus team rollback <version>`, atomic over the whole baseline — skill packs/watchers/workflows/config pinned by version).
- [ ] **A sealed Vault backend** [NEW] *(moved from Phase 29 (now Phase 19), 2026-11-26)* — works with no session keyring, which a container or a headless Linux host does not have. The key comes from the platform's secret store; the server starts locked until it has it. *(2026-12-23: until then a Linux machine with no desktop session needs the keyring command `nimbus init`, `nimbus start` and `nimbus doctor` print, which CI runs as printed in a clean container. The owner approved an opt-in store for a single user's machine, ahead of this phase, the same day: `nimbus vault use sealed-file`, with the key in a private file, a systemd credential, or a passphrase typed at each start (I71). A server that starts locked is still this row.)*
- [ ] **Team credentials and a team profile** [NEW] *(moved from Phase 29 (now Phase 19), 2026-11-26)* — service accounts and bot tokens; personal connectors (mail, calendar, personal drives) are off on a server unless the operator turns one on.
- [ ] **Always-on intake** [NEW] *(moved from Phase 29 (now Phase 19), 2026-11-26)* — alert and deploy webhooks arrive at the server and produce pushed briefs in chat (builds on the incident engine's alert sources, Phases 10 and 17).
- [ ] **Approvals in chat under policy** [NEW] *(moved from Phase 29 (now Phase 19), 2026-11-26)* — the shipped typed-confirmation cards, plus a rule for who may approve what.
- [ ] **A remote agent door** [NEW] *(moved from Phase 29 (now Phase 19), 2026-11-26)* — team members' agents reach the server's [agent door](./phase-28-the-agent-door.md#phase-28--the-agent-door) over the network, each as an identified user; the credential never leaves the server.
- [ ] **A pull-request check** [NEW] *(moved from Phase 29 (now Phase 19), 2026-11-26)* — the shipped GitHub Actions against the team server.
- [ ] **Laptop and server together** [NEW] *(moved from Phase 29 (now Phase 19), 2026-11-26)* — a personal gateway treats the team server as a federation peer; personal data stays on the laptop.
- [ ] **Teams watcher notices** *(moved from Phase 6 § ChatOps, 2026-11-26)* — route an opted-in watcher's counts-only notice to a designated Teams channel, as the Slack half does since 2026-11-16 (`[watcher.chatops]`, `chatops.watcherNotice`, ledgered before the post; I23, static D17(c) and (d)). The `namespaceNotify` `ReplyTarget` and its dispatcher branch exist; a Teams binding and its I23 and I29 treatment do not.

## Wave 2 — Paved Roads *(curated agent + golden paths)*

- [ ] **Team skill packs** — versioned, team-authored packs shaping the agent's reasoning (incident response, PR-review standards, deploy checklist, house rules); distributed via the W1 repo.
- [ ] **🔒 Skill-pack HITL invariant** — a pack can tighten but never loosen the HITL gate; rejected at load if it tries.
- [ ] **Golden-path scaffolding** — `nimbus scaffold service <name>` (**HITL**): reads the team IDP + skill packs, generates the team-standard skeleton (repo layout, required checks, ownership + on-call, dashboard), files the catalog entry.
- [ ] **New-hire onboarding agent** — `nimbus onboard <service|team>`: read-only brief (architecture, owners, recent incidents, golden path, who-to-ask); emits `agents.onboard.briefReady`.
- [ ] **Convention-drift detector** — flags services diverging from the golden path; feeds W3.
- [ ] **"Ask the team" federated Q&A** — `nimbus ask --team`: scope-permissioned fan-out across teammates' indexes with provenance. **Highest-risk item; ships experimental, opt-in, behind a dedicated security/privacy sub-spec** (query-text minimization, peer-side logging policy, cross-federation injection via `I11`, fan-out cap).
- [ ] **Team-standard PR-review agent** — Phase 10 pre-review (`nimbus pre-review`, shipped 2026-11-19) driven by the team skill-pack standards.
- [ ] **Runbook-as-agent execution** — team-distributed runbooks, **HITL per step**. *Absorbs (owner ruling 7, 2026-11-23) the team skill-pack part of Phase 17's* Live runbook driving *and the skill-pack tone and templates of* Live incident scribe + comms*: the owner's own runbooks and templates are delivered (Phase 10 IC6, IC9b); only the team-distributed form remains.*
- [ ] **Skill-pack feedback loop** — engineers flag unhelpful packs; routes to the lead dashboard (W3).

## Wave 3 — The Lead's-Eye View *(team intelligence; can parallel W2)*

> The bus-factor radar, toil heatmap (per-user mode), and onboarding agent run on a **single Gateway's already-indexed data** (Phase 3 graph + audit log) — the lightest deps in the phase; they could be pulled forward as standalone built-ins (even early), with federation only enriching them.

- [ ] **Knowledge-risk / bus-factor radar** — `nimbus risk [--team|--service]`: single-points-of-knowledge, review bottlenecks (sole reviewer OOO — joins on-call/calendar + review history), undocumented-critical surfaces. **Names services at risk, never ranks individuals**; opt-in; privacy contract test.
- [ ] **Team value/ROI report** — `nimbus team report [--since 7d]`: aggregate (incidents surfaced, time-to-context, HITL actions, stale flags caught, post-mortems drafted, onboarding briefs) — **no per-engineer attribution**.
- [ ] **Toil heatmap** — mines the audit log for repeated action types / workflows / incident patterns → what to automate next; per-user mode (single index) + team-aggregate (counts of action types only, opt-in, raw logs never leave a machine); `nimbus toil flag` for explicit signals.
- [ ] **Onboarding-readiness score per service** + **golden-path compliance scorecard** (feeds Phase 8 scorecards).
- [ ] **Team huddle briefing** (formalizes Phase 6's stub) + **lead dashboard** (radar + ROI + toil + drift/compliance + skill-pack feedback queue).

## Wave 4 — Team Automation Governance

- [ ] **Team standing-approval templates** — lead-curated, distributed via W1; a template **proposes**, each engineer must confirm adoption (never force-granted); inherits Phase 10 scope/expiry/ceiling/confidence constraints.
- [ ] **"What changed in our Nimbus" digest** — auto-changelog when the team baseline changes.

<a id="phase-19-team-engineering-metrics"></a>

## Wave 5 — Team Engineering Metrics *(moved from Phase 8 on 2026-11-30, owner ruling)*

The team-shaped rows of Phase 8: vendor DORA connectors, developer-experience surveys, the SLO forecaster and the team-boundary pieces of its knowledge graph. They read a team's numbers rather than one engineer's, so they belong with the Lead's-Eye View of Wave 3. Their privacy posture is unchanged: ingest only the user's own team metrics, never individual-engineer PII beyond what the user can already see in the source.

- [ ] **LinearB** *(moved from Phase 8 Wave 2, 2026-11-30)* — DORA metrics, deploy frequency, cycle time, deploy events, team rosters; `dora_metric` + `engineering_metric_snapshot` item types; read-only
- [ ] **Jellyfish** *(moved from Phase 8 Wave 2, 2026-11-30)* — engineering allocation, deliverable progress, team metrics; SSO-gated authentication; read-only
- [ ] **Swarmia** *(moved from Phase 8 Wave 2, 2026-11-30)* — DORA dashboards, work-item flow, investment dimensions; read-only
- [ ] **Sleuth** *(moved from Phase 8 Wave 2, 2026-11-30)* — deploy tracking, change failure rate, recovery time, lead time; `dora_metric` item type; read-only; `sleuth.incident.acknowledge` HITL
- [ ] **Developer-experience (DevEx) metrics** *(moved from Phase 8 Wave 2, 2026-11-30)* — connectors for DX, Atlassian Team Health, Jellyfish DevEx surveys; new `/excellence/devex` Tauri route renders survey scores side-by-side with the DORA grid; data flows through the same telemetry pipeline; drilldowns into specific surveys / sentiment categories; balances delivery speed with developer-burnout signal
- [ ] **SLO burn-rate forecaster** *(moved from Phase 8 Wave 2, 2026-11-30)* — connects to Datadog / Prometheus SLIs; runs a local regression on deploy frequency × change-failure rate × recent incident pattern × day-of-week seasonality to forecast whether the team will blow their error budget before month end; dashboard surfaces top-N feature contributions so the forecast is not a black box; no external ML infrastructure required
- [ ] **Privacy contract test** *(moved from Phase 8 Wave 2, 2026-11-30)* — asserts no individual-engineer-keyed metric is indexed unless the user is explicitly admin/owner in the source system
- [ ] **Cross-team dependency graph** *(moved from Phase 8 Wave 4, 2026-11-30)* — extends Phase 3 relationship graph with team boundaries; resolves "what other teams' services depend on mine?" without a live catalog API call
- [ ] **Team policy library** *(moved from Phase 8 Wave 4, 2026-11-30)* — shared policy fragments (HITL thresholds, connector allowlists, retention floors) consumable by the Phase 6 policy engine when available; on a solo machine, used as user-level config presets

## Acceptance Criteria

- `nimbus team join <repo>` applies all team config in under 2 minutes (zero secrets from the repo); per-user OAuth/PAT is the only remaining step; a missing/invalid baseline signature is refused on every machine.
- A baseline edit reconciles to a subscribed Gateway within one cycle after an approved preview; a policy-violating connector is refused fleet-wide; a canary rollout updates only the canary subset; `nimbus team rollback` reverts atomically.
- A skill pack shapes agent behavior on every subscribed machine; a pack attempting to auto-approve a HITL action is rejected at load.
- `nimbus risk --team` flags a bus-factor-1 service + a review bottleneck in <15s, naming services not individuals; `nimbus team report` produces an aggregate report with zero per-engineer attribution.
- Wave 5 (from Phase 8): DORA dashboard renders 4-metric × 7-day / 30-day / 90-day grid for one indexed team without a live API call to LinearB / Jellyfish / Swarmia / Sleuth
- Wave 5 (from Phase 8): Privacy contract test passes: no individual-engineer-keyed metric is indexed unless the user is explicitly admin/owner in the source system

<a id="phase-29--the-team-server"></a>
<a id="phase-29-the-team-server"></a>

## Team server

*Folded in from Phase 29 (now Phase 19), 2026-11-26 (owner ruling: spine slot S5 is removed; the team server is part of this phase). Nothing in this subsection is built. Its eight rows are in Wave 1 above (seven moved, *Service artifacts* merged into Phase 12 (now Phase 20)'s *Docker image* and *Helm chart* rows). The owner's ruling OR-ECO-3 of 2026-11-12 stands: an always-on, self-hosted server a whole team shares, and still no Nimbus-operated cloud.*

**Goal:** A Nimbus that a team runs on its own server: always on, with no desktop session, holding the production credentials in one place, answering questions and taking approvals in the team's chat. There is still no Nimbus-operated cloud. It is the shape teams adopt in, and it is what lets an engineer's agent act on production without that engineer, or that agent, holding a production credential. That holds for an agent that reaches production only through the server: the gate guards what passes through it.

### Team server guardrails

- **No approval behind a browser page.** A bearer-token approval page turns script injection into approve-anything; approvals stay in chat cards, the desktop app and the terminal (carried from the ecosystem landscape's non-goals).
- **No plaintext credentials.** The sealed backend below is selected only by explicit configuration and never as a fallback (non-negotiable 3).
- **Loopback stays the default.** Today every HTTP listener answers only when it is addressed as loopback (`I45`), the HTTP write surface is a short allowlist behind bearer auth (`I13`), and the LAN server, the one surface that can already be configured beyond loopback, binds to loopback unless told otherwise and limits the methods it accepts (`I5`, `I6`). A team server widens that on purpose, by explicit configuration. This section is not approval of any network posture: the phase's spec has to say which of those invariants it amends, under the triple rule.

### What the team server's spec must decide

The network posture and the invariants it amends; identity for remote callers; the sealed backend's key handling; and what a server refuses to index.

### Team server acceptance criteria

- On a fresh Linux host with no keyring and no display, the documented container start reaches a first answered chat question within 15 minutes, and CI exercises that path on each release.
- No credential is readable at rest without the unseal key, proven by a test; a restart without the key leaves the server locked.
- An agent on a laptop that holds no production credential completes a guarded write through the server after an approval in chat, and the server's ledger records it.

*Overlap with this phase's own criteria: the team-server criteria above and the fleet criteria in Acceptance Criteria (baseline signature, `nimbus team join`) both stay; none was dropped.*
