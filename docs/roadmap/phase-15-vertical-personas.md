# Phase 15 — Vertical Personas

<a id="phase-18--vertical-personas"></a>

<a id="phase-18-vertical-personas"></a>

<a id="phase-14--vertical-personas"></a>

<a id="phase-14-vertical-personas"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 14 until 2026-11-30, and Phase 18 before 2026-11-26)*

**Goal:** Lift Nimbus out of pure dev-tool framing by shipping a tight set of **persona-targeted built-in agents** that turn the existing indexed data into category-defining experiences for audiences with high willingness to pay and high evangelism potential. Each persona is built **only on already-indexed data** — no new connector categories required. The bet: Nimbus is uniquely positioned to serve narrow audiences cloud agents can't (because the data is private, regulated, or low-volume per-customer); each persona becomes a viral wedge into that audience. Discipline: this phase is **read-only built-in agents**, not new feature areas — every persona is a Markdown brief over data already in the index.

> **Composes with Phase 5 connectors:** every persona's data sources are already-shipped Phase 5 connectors. Solo founder reads Stripe + Mercury + Intercom; OSS maintainer reads GitHub + Slack/Discord + Linear; indie creator reads Stripe + indexed analytics exports; academic reads Zotero + arXiv. **No new mandatory connectors gate this phase.**
>
> **Composes with Phase 13 (Agent Honesty Surfaces):** every persona agent is subject to the same calibration audit / bias diagnostic / refusal log primitives. Niche audience does not mean reduced rigor.

## Dependencies

- Phase 4 multi-agent orchestration + LLM router + Plugin API v1
- Phase 5 Tier-1 connectors landed (Stripe, Mercury, Intercom, Zendesk, Greenhouse, Lever — already shipped; Phase 5 is complete)
- Phase 13 Wave 5 eval framework (each persona agent ships with `evals/*.eval.json` and is gated by it)
- Phase 9.5 marketplace registry (long-tail personas land as community extensions; first-party set bounded)

## Persona Briefs (read-only built-in agents)

- [ ] **`nimbus founder` — solo-founder dashboard** — parallel sub-agents over Stripe (MRR / ARR / churn / top customers), Mercury (runway / burn rate / inflows), Intercom + Zendesk (top customer questions this week), Calendar (sales-call prep for the next 7 days), GitHub (this week's commits-to-features attribution). Output is a Markdown brief structured as: Money, People, Product, Calendar. Read-only; no HITL. **Composes with Stripe + Mercury connectors already shipped.** Daily watcher variant pushes the brief on the user's configured morning schedule. Cloud agents structurally can't do this — they don't have read access to Stripe + Mercury + Intercom + Calendar in one place under any reasonable enterprise contract.
- [ ] **`nimbus maintainer` — open-source maintainer brief** — for OSS maintainers running Nimbus against their own project: parallel sub-agents over GitHub (new issues + pattern-match against historical bug clusters via the relationship graph, "this is a duplicate of #1234" detection, PR reviewer recommendations via the people graph, neglected PRs sorted by age × contributor seniority), Discord / Slack community channels (top-N questions asked but unanswered this week, sentiment trend), Linear (if the project uses it). Output is a Markdown brief structured as: Issues, PRs, Community, Contributors. Read-only; no HITL. **High-status audience** — OSS maintainers are advocates and influencers; this is a recruitment vector disguised as a feature.
- [ ] **`nimbus creator` — indie-creator analytics agent** — for YouTubers / Patreon creators / Twitch streamers / newsletter-runners: pulls from a thin set of indexed connectors (YouTube Analytics export via the existing Filesystem v2 path, Patreon API, Twitch API, ConvertKit / Substack / Beehiiv export, Stripe for creator-economy revenue, Discord for community engagement). Output: per-week brief on what your audience asked for, which content matched, where churn fired, which platform's audience is most engaged. New first-party connectors here are minimal — most data lands via filesystem export from creator-platform CSVs. **Stretch:** dedicated YouTube + Patreon + Twitch MCP connectors land as community extensions per the Phase 9.5 marketplace pattern.
- [ ] **`nimbus academic` — research mode** — for researchers / grad students / academics: parallel sub-agents over Zotero (citation graph traversal, "which papers cite paper X that I've already read"), arXiv exports / RSS feeds (new papers in user-configured topic categories matched against the user's bibliography), Readwise / Raindrop (the user's own highlights + saved articles), filesystem (LaTeX project tree → "which papers are cited but not yet read"). Output: a "literature review pulse" brief per topic + per-paper "context" briefs ("what does my existing reading say about this paper's claims"). Closes the "Mendeley/Zotero never had AI" gap. Read-only; no HITL.
- [ ] **`nimbus taxes` — annual tax-prep agent** — once-a-year flagship feature. Assembles a CPA-ready bundle from Stripe + Mercury + Expensify (Phase 5 deferred) + Ramp (shipped 2026-05-31) + Mercury (the connector already shipped surfaces transactions but not categorized — the agent does the categorization). Output: a `.zip` containing categorized expense tables (XLSX + CSV), 1099 / international-equivalent receipt index, charitable-contribution summary, business-vs-personal split, cover memo. Annual willingness-to-pay is enormous; sticky feature; cloud agents can't legally aggregate financial data across providers under most consumer banking T&Cs.
- [ ] **`nimbus health` — personal health-data brief (stretch)** — opt-in, off by default. For users who import Apple Health / Garmin / Whoop / Strava data via filesystem export, the agent surfaces a weekly brief: sleep + recovery trends, training load, anomalies. **Strict privacy contract:** the data never leaves the machine; the connector is read-only; the data is excluded from any federated namespace by default; a contract test asserts no `health.*` item type can be exposed in a Phase 6 federation namespace. Cloud agents face HIPAA-like constraints that make this category radioactive for them.

## Revenue beside cost

- [ ] **Revenue as the other side of product cost** [NEW] *(owner ruling 2026-11-26, Cost Pack spec)* — revenue per product beside `nimbus cost products`, from Stripe first, with the sources pluggable. Phase 7's product mapping (`[[cost.rule]]` `set = { product = … }`) is the key it joins on.

## Persona-Configuration Surface

- [ ] **`[persona.<name>]` config blocks** — each persona's morning-brief frequency, brief sections to include/exclude, alerting thresholds, and connector-source preferences live in TOML. Composes with the Phase 3.5 profile system and the Phase 8 Wave 6 agent-persona block — a `persona = "founder"` profile auto-enables `nimbus founder` daily and routes its output to the user's configured surface (Slack DM, mobile push, terminal).
- [ ] **Persona discovery** — `nimbus persona list` shows available personas; `nimbus persona enable <name>` switches the active default; `nimbus persona configure <name>` opens the TOML block in the user's editor. Onboarding lift — the wow query for a solo founder is `nimbus founder`, not the generic `nimbus ask`.

## Acceptance Criteria

- `nimbus founder` against a seeded test corpus (synthetic Stripe + Mercury + Intercom data) produces a Markdown brief covering MRR / runway / top-3 customer questions / next-7-days calendar in under 15 s on a mid-range laptop, with no live API call beyond what's already in the local index.
- `nimbus maintainer` against a seeded OSS-project corpus correctly identifies a duplicate-issue cluster (verified against a labeled fixture) and recommends a reviewer via the people graph with citation links.
- `nimbus academic` against a seeded Zotero corpus + a manually-imported arXiv paper produces a "context" brief naming the user's own previously-read papers that bear on the new paper's claims; brief includes per-claim evidence links.
- `nimbus taxes --year 2026 --output ./taxes-2026.zip` produces a self-verifying ZIP whose `verify.sh` passes against the gateway's release pubkey; the bundle contains categorized expense tables totaling the same gross revenue as the underlying Stripe + Mercury raw data (verifiable by cross-sum).
- Every persona ships with an `evals/*.eval.json` suite consumed by the Phase 13 Wave 5 framework; the per-persona quality score is published in the marketplace listing.
- Privacy contract: `nimbus health` data is excluded from federated namespace shapes by construction — verified by a contract test that issues a `health.*` namespace export and asserts it fails the namespace shape validator.
