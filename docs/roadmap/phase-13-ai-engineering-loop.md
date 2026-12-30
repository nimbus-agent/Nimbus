# Phase 13 — AI Engineering Loop

<a id="phase-9--ai-engineering-loop"></a>

<a id="phase-9-ai-engineering-loop"></a>

<a id="phase-11--ai-engineering-loop"></a>

<a id="phase-11-ai-engineering-loop"></a>

Part of the [Nimbus Roadmap](../roadmap.md).

*(formerly Phase 11 until 2026-11-30, and Phase 9 before 2026-11-26)*

**Scope (owner ruling 2026-11-30):** the phase closes on `nimbus model-health`, `nimbus rag-health`, the open rows of the Wave 5 eval framework and the Wave 6 honesty surfaces, the `eu-ai-act` compliance framework (moved here from Phase 11) and the connectors those need; which connectors is decided when the phase opens. The rest of the vendor roster below is community-extension-leaning and does not gate the phase. **Acceptance criteria:** a criterion that names a vendor gates only if a gating item needs that vendor (the Pinecone watcher does, through `nimbus rag-health`) or the vendor is chosen as an anchor when the phase opens; otherwise it is deferred, as the Braintrust watcher is unless an anchor choice says otherwise. The phase's spec marks each criterion when it is written.

> **Sequencing (2026-06-17 overlay; superseded 2026-11-26: the phase number is the build order, see [Build order](../roadmap.md#build-order)):** Build-order slot **S7** (Track 1; numbered S5 until 2026-11-12) — demoted commodity (API-fakeable ML/AI connector breadth). The `nimbus model-health` / `rag-health` agents may pull forward; the connector ingestion lands behind the spine. See [§ Phase 7+ Sequencing Spine](./historical-sequencing-spine.md#phase-7-sequencing-spine).

**Goal:** Bring the tool surface that ML engineers and AI-product teams already use into the local index, and ship `nimbus model-health` + `nimbus rag-health` to surface actionable status without a live API call. Read-first for ingestion; HITL on the few write tools (`prompt.deploy`, `model.promote-stage`, `feature.publish`) because pushing a prompt or promoting a model is a production change.

> **Composes with Phase 12 (Security Engineering):** supply-chain attestations from Phase 12 Wave 4 extend to model artifacts — a deployed model can be queried "does it have a signed SLSA provenance? what's its base-model dependency CVE state?"
>
> **Composes with Phase 10 (The Autonomous Agent):** Phase 10's incident correlation engine pulls AI-Eng Loop signals when an LLM-backed feature is in the affected scope. Phase 10's standing-approval engine can suppress noise from `nimbus model-health` after N consecutive identical decisions.

## Dependencies

- Phase 4 LLM router + multi-agent orchestration
- Phase 4 Plugin API v1
- Phase 3 connector mesh + relationship graph
- Phase 8 service catalog (AI features attribute to services and route to owner teams)
- Phase 3.5 telemetry counters

## Wave 1 — LLM Observability & Evaluation

- [ ] **Helicone** — LLM traces, latency p50/p95/p99, cost per request, error rate; read-only
- [ ] **Langfuse** (open source, self-hostable) — traces, sessions, prompt versions, eval datasets; `langfuse.prompt.deploy` HITL
- [ ] **LangSmith** — traces, datasets, eval-run results, prompt versions in LangSmith Hub; `langsmith.prompt.commit` HITL
- [ ] **Braintrust** — eval runs, scorers, prompt versions, regressions; `braintrust.prompt.deploy` HITL
- [ ] **Promptfoo** (open source CLI) — eval-run state from `promptfoo.yaml` runs in CI; read-only
- [ ] **Prompt-regression watcher** — fires when an eval-suite pass-rate drops below threshold (configurable; default 95% of trailing 7-day mean)
- [ ] **AI context minimizer** — periodic agent over Helicone / Langfuse / LangSmith trace ingestion; analyses prompt traces, identifies context segments the LLM didn't materially use, and surfaces removal suggestions; directly reduces token cost and latency on the user's own prompts
- [ ] **Model-weight integrity** — optional digest pinning / signature verification of local GGUF weights, reusing the existing SHA-256 / Ed25519 machinery; `nimbus llm verify`; pin known-good digests in config. Two modes: **`warn`** (default — log drift, continue) and **`strict`** (fail-closed — refuse to load the model / run inference on a verification mismatch). Because a substituted model is a total compromise of the agent's reasoning, `strict` is the recommended posture for security-sensitive deployments and can be pinned fleet-wide via the Phase 19 team baseline / Phase 20 org policy. Closes the "Local model supply chain" residual risk in [`SECURITY.md`](../SECURITY.md); becomes a structural invariant (wiring + invariants-file row + enforcement test) only once wired.

## Wave 2 — ML Model Lifecycle

Phase 5/6 already index model registry entries from MLflow / SageMaker / Vertex AI; Phase 13 adds the **operational** signals.

- [ ] **Arize AI** — model monitors, drift signals, performance segments; `arize.monitor.acknowledge` HITL
- [ ] **WhyLabs** (open core) — data profiles, drift detections, model performance; `whylabs.monitor.silence` HITL
- [ ] **Feast** (open source) — feature views, online/offline freshness, materialisation status; `feast.feature.materialize` HITL
- [ ] **Tecton** — feature pipelines, materialisation state, online-store health; `tecton.feature.publish` HITL
- [ ] **Fiddler** — model performance, fairness/bias monitors, segment drilldowns; `fiddler.monitor.acknowledge` HITL

## Wave 3 — Vector Stores & RAG Infrastructure

- [ ] **Pinecone** — indexes, namespace stats, vector count, recent upsert/delete events; read-only (Phase 13 write surface deferred)
- [ ] **Weaviate** (open source, self-hostable) — classes/collections, object counts, schema versions, recent imports; read-only
- [ ] **Qdrant** (open source, self-hostable) — collections, point counts, snapshot list; read-only
- [ ] **Chroma** — collections, embedding-function versions, document counts; read-only
- [ ] **Ragas / TruLens** (CLI integration) — RAG eval runs, faithfulness / answer-relevance / context-precision scores; read-only
- [ ] **Embedding-drift watcher** — fires when a vector index's embedding-function version diverges from the model that originally embedded the indexed content; surfaces in morning briefing

## Wave 4 — AI Cost & Governance

- [ ] **OpenAI usage export** — per-API-key, per-model spend, token counts, daily aggregates; read-only *(Built on by [Phase 7](./phase-07-the-cost-pack.md#phase-7--the-cost-pack).)*
- [ ] **Anthropic usage export** — per-API-key spend, token counts, model breakdown; read-only *(Built on by [Phase 7](./phase-07-the-cost-pack.md#phase-7--the-cost-pack).)*
- [ ] **AWS Bedrock spend** (via Cost Explorer) — per-model invocations, on-demand vs. provisioned spend; read-only *(Built on by [Phase 7](./phase-07-the-cost-pack.md#phase-7--the-cost-pack).)*
- [ ] **Vertex AI spend** (via Cloud Billing export) — per-model spend, prediction unit counts; read-only *(Built on by [Phase 7](./phase-07-the-cost-pack.md#phase-7--the-cost-pack).)*
- [ ] **`eu-ai-act` compliance framework** *(moved from Phase 11, Compliance Receipts, on 2026-11-30, owner ruling)* — the Article 13 transparency report as a `nimbus compliance bundle --framework eu-ai-act` framework, built on Phase 11's bundle plumbing; it lives here because its control evidence is this phase's model-weight integrity and model-policy registry
- [ ] **Model-policy registry** (in-Nimbus) — declarative policy: which model class for which task class, redaction policy before send, data-residency mappings; `policy.update` HITL
- [ ] **AI cost watcher** — fires when 24 h spend exceeds 7-day rolling average by configurable threshold (default 50%); surfaces in morning briefing *(Built on by [Phase 7](./phase-07-the-cost-pack.md#phase-7--the-cost-pack).)*
- [ ] **Policy-violation watcher** — fires when an LLM call routes to a model class violating the active policy (e.g. PII data class to non-residency-compliant model); blocks via the existing LLM router air-gap mechanism

## Built-in Agents

- [ ] **`nimbus model-health [<model-name>]`** — parallel sub-agents over LLM observability + eval + cost connectors; per-model brief with latency p50/p95/p99, eval-suite pass rate trajectory, cost burn vs. budget, recent prompt regressions, drift indicators; emits `agents.modelHealth.briefReady`
- [ ] **`nimbus rag-health [<rag-app-name>]`** — parallel sub-agents over vector-store + RAG-eval + ingestion connectors; per-application brief with retrieval-quality scores, embedding-version drift, vector-store health, knowledge-base freshness, recent ingestion failures; emits `agents.ragHealth.briefReady`

## Wave 5 — Extension Eval Framework (Marketplace prerequisite)

This wave delivers the **author-facing eval surface** that the Phase 9.5 Marketplace consumes as the quality column. Scoped narrowly to *extension authors*, not to end users — per-user calibration UIs are explicitly deferred until the post-Phase 9.5 install base supports statistically meaningful per-user sample sizes. The framing is **transparency, not comparison**: there are no "cloud equivalent cost" numbers (legally risky, gameable, and the providers reprice faster than we can chase). The framing is "here's what this extension scored against its own evals on a reproducible harness."

- [x] **`nimbus eval` CLI + runner** — `nimbus eval --package <dir> [--suite <file>] | --extension <id> | --installed [--threshold <n>] [--json]`. Reads `evals/*.eval.json` from the extension's package root (suites of cases with a tool name, a fixed input and a deterministic rubric), runs each case against the extension's MCP tool surface with fixed inputs and the network off, inside the same sandbox the gateway uses at runtime (`I15`), and writes a deterministic integer score plus a per-rubric breakdown. `--package` runs gateway-free, where typing the command is the consent; `--extension` and `--installed` go through the gateway and ask the owner once per run. The format shipped in project 5's PR 1 (2026-10-29, `registry-format`); the runner and `nimbus eval --package` shipped in PR 2 (2026-10-29: the gateway's `__nimbus-eval` role, no network and no credentials, invariant I49 / static D38); `nimbus eval --extension <id>` shipped in PR 3 (2026-10-29: the gateway's `extension.eval`, verified before ONE never-delegable owner approval, re-verified after it, no run grant needed or granted). `nimbus eval --installed` shipped in PR 5 (2026-10-30, terminal-only: one approval for every enabled, non-starter-pack installed extension, at most 50 per run).
- [ ] **Eval schema helper in `@nimbus-dev/sdk`** — the eval suite format lives in `registry-format` (shipped 2026-10-29), not in the SDK. An optional typed `defineEvalSuite` helper is not in `@nimbus-dev/sdk` yet and blocks nothing. Rubrics are deterministic only in v1 (exact match, JSON pattern match, set membership); LLM-as-judge rubrics are a later follow-up, gated on a regression study against the deterministic baseline.
- [x] **Registry-side score computation** *(project 5 PR 4, 2026-10-30)* — the registry's CI computes the score in a secret-free job (extension code never runs in the job that holds the registry root key) and signs it into the index entry. The score is exact, not "within rounding": integer arithmetic, so the same package gives the same score and any difference is a mismatch. This closes the "authors ship evals that pass for them but not anyone else" attack vector, because the author never submits a number. Shipped as the registry action's `score` mode in a `score` job of the sign workflow (read-only token, no environment, no secrets; the pinned release's `nimbus-gateway-linux-x64`, checked against its `SHA256SUMS` line, runs each unsigned version's suites through the `__nimbus-eval` role under a 14-minute run budget) whose `scores.json` the `sign` job reads as untrusted input: a version with eval suites is signed only with a valid score bound to its own id, version and package digest, and is otherwise skipped until a later run. The check job scores a pull request's version the same way. See [`registry-hosting.md` § Eval scores](../registry-hosting.md#eval-scores). The capability and the workflows ship; the official registry in `nimbus-mcp-servers` scores in a keyless job (nimbus-agent/nimbus-mcp-servers#62, 2026-11-02), and its index carries a score for Readwise 0.2.1.
- [x] **Quality score persistence** — the score and its per-rubric breakdown are stored as a registry-signed `quality` field on the version's index entry, not in the manifest: the party that measured the score signs it, and the author does not. The format shipped 2026-10-29 (PR 1). The gateway caches no index entries, so there is no table: since PR 4 (2026-10-30) `registry.search` and `registry.info` read the score from the freshly verified index (`quality: { score, cases, passed } | null`, and on `info` a capped `qualityInvalid` reason for a malformed one), and `nimbus extension search` / `info --registry` show it (`Quality` column; `quality N/100 (measured by <registry>)` or `not evaluated`). The desktop Marketplace tile shows it too (2026-11-18). A package installed from a local folder has no score. A version whose registry signed no score shows `not evaluated`.
- [x] **Local quality regression test for end users** *(project 5 PR 5, 2026-10-30)* — `nimbus eval --installed` runs every installed extension's declared suite against the local environment. Useful for the user who wants to confirm an extension still scores what the marketplace claimed. Exit code 1 on a configurable regression threshold (`--threshold`, default 5: a regression is the registry's score minus the local score above it). The comparison is with the score the extension's source registry signed for the same version, so it needs a registry that publishes scores; the official registry in `nimbus-mcp-servers` does (Readwise 0.2.1), and a version with no signed score reads "no registry score". Integrating the result with the auto-update HITL prompt belongs to project 6's "Quality regression watcher" row, not here.
- [ ] **Built-in agent eval suites and brief cost footer — split from project 5 on 2026-10-29** — a separate follow-up project. The first-party `expert`, `impact`, `catchup`, `oncall` and `standup` agents ship with eval suites of their own, and the CI gate runs them on every PR and refuses regressions beyond a threshold (default 5 points). Every brief output by those agents carries a transparency footer: `tokens: <local-count>, outbound: <count> calls, time: <wallclock-ms>`, with **no "cloud equivalent" numbers** (the framing is "here's what we used", not "here's what a different product would have charged"). `meeting-prep`, `model-health` and `rag-health` were dropped from the earlier list: `meeting-prep` was closed deliberately (its "Reopens if…" entry says the Wave 5 mention does not reopen it), and `model-health` and `rag-health` are unshipped rows under *Built-in Agents* above, so they have no agent to evaluate.

## Wave 6 — Agent Honesty Surfaces

User-facing trust surfaces. "AI safety" as a product feature, not a marketing word. The framing is: every time the agent runs, the user accumulates evidence about *this specific Nimbus instance's behaviour on their data*. Phase 13 turns that evidence into legible surfaces. None of these are possible for cloud agents at the per-user level because cloud agents don't have an honest record of refusals + per-user calibration + per-user bias signals.

- [ ] **Calibration audit (`nimbus audit calibration [--since <dur>]`)** — for every agent claim that carried a confidence score, the audit looks at whether the user subsequently corrected, retried, or rejected the result, and computes a personal calibration curve (claimed vs observed). Output: 2-D scatter plot (Tauri dashboard) + numeric Brier score + per-agent breakdown (`expert` calibrates better than `impact` on this user's data, say). Calibration curve is also exposed to the router so the router can demote agents whose confidence is over-stated for this user.
- [ ] **Bias detection diagnostics** — analyzes the agent's output history for systematic skews on this user's queries. Catalog of detectors in v1: (a) reviewer-recommendation gender skew (compares the gender-detected suggested reviewer rate vs the team's actual rate), (b) recency-over-relevance skew (compares how often the agent's top result is the most-recent vs the actual highest-ranked by other signals), (c) seniority-attribution skew (does the agent attribute decisions to senior engineers when ownership graph shows otherwise), (d) service-coverage skew (the agent under-surfaces results from connectors with lower volume even when relevant). Output is a diagnostic per user — not a fix, just transparency. Cloud agents cannot offer this honestly because the diagnostic depends on the user's own ground-truth correction history.
- [ ] **Refusal log** — every time the agent refuses to do something (insufficient context, low confidence, HITL not granted, missing connector, prompt-injection guard fired), the refusal is logged with reason code + the originating query + the would-be tool call. `nimbus audit refusals [--since <dur>]` surfaces the log. Lets the user contest a refusal ("the agent refused to give me X — why?") and feeds the bias detector. Many cloud agents *silently* refuse or substitute a generic answer; visible refusals are a Nimbus differentiator.
- [ ] **`nimbus audit replay <session-id>` honesty extension** — extends the M3 replay format to include refusal events + confidence-score evolution across the session (where did the agent's confidence climb, where did it dip), so the replay is not just "what did the agent do" but "what did the agent *think it knew* and how did that evolve."
- [ ] **Confidence-rebuilds-trust loop** — when the user corrects an answer (via the existing "wrong answer" one-keystroke feedback), the calibration curve updates, and the router uses the new calibration to lower the agent's claimed confidence on similar queries. The loop is **personal and local** — no aggregation, no fleet learning, no surveillance.
- [ ] **`[ai_engineering.honesty]` config block** — opt-out toggle (default on) for the calibration tracking. Privacy-conservative default: honesty surfaces operate on data the user could already see in their own audit log; nothing new is collected; the surfaces are *views* of existing data.

## Stretch (does not gate phase completion)

- [ ] **Long-tail vendors as community extensions** — Aporia, Phoenix Arize, OpenLLMetry, Pezzo, Hopsworks, Featureform, Dynamic.ai, Confident AI, DeepEval
- [ ] **Eval-as-a-watcher** — `nimbus` runs Promptfoo evals locally on a configurable schedule against locally-indexed prompt versions; results feed `nimbus model-health`. Two use cases share the same primitive: (a) **zero-shot bring-your-own-model evaluator** — download a newly released open-source model and run the existing eval suite locally to see if it is better for the team's use case; (b) **prompt A/B testing** — route a prompt-diff through the same eval suite and compare pass rates before recommending the new version
- [ ] **Local fine-tuning data curation** — agent identifies high-quality human artefacts (well-written incident post-mortems, effective PR reviews, polished design docs) from the local index and packages them into a JSONL dataset for Phase 14 style / voice fine-tuning; distinct from Phase 14's tool-use trace dataset builder (which targets agent traces); user approves the dataset before fine-tune kickoff
- [ ] **Bring-your-own-model fine-tune trace** — when Phase 14 (AI v2) ships fine-tuning, Phase 13 indexes the resulting fine-tuned model's training-run telemetry as `ml_model` rows

## Acceptance Criteria

- A connected Helicone account with 1M+ traces indexes recent traces (last 24 h) in under 60 s; `nimbus model-health gpt-4o-prod` returns latency p50/p95/p99 + cost burn from the local index in under 15 s with no live API call
- A prompt-regression watcher fires on a connected Braintrust suite when pass-rate drops below threshold; surfaces in morning briefing
- `nimbus rag-health my-rag-app` returns retrieval-quality scores from a connected Ragas eval-run history + vector-store stats from Pinecone in under 15 s, locally
- An embedding-drift watcher detects a Pinecone index whose embedding-function version no longer matches the indexing-time model and surfaces a structured remediation suggestion (re-index)
- AI cost watcher fires on a 50 % daily-spend spike against the 7-day rolling baseline; surfaces in morning briefing with per-key attribution
- Policy-violation watcher blocks an LLM call routing to a non-policy model class (verified via LLM router integration test); decision recorded in audit log
- Privacy contract: no LLM trace body content is exfiltrated; only per-trace metadata (latency, cost, model id, success/error) is indexed unless the user explicitly opts in via `[ai_engineering].index_trace_bodies = true`
- Wave 5 reproducibility gate: `nimbus eval --extension <id>` against a sample first-party extension produces exactly the same integer score inside a fresh sandbox as the score the registry signed into that version's index entry at publish time — verified by an integration test that publishes a test extension, fetches it back, runs `nimbus eval`, and asserts equality. This is the property Phase 9.5's registry-side reproducibility check depends on.
- Wave 5 built-in-agent CI gate: moved to the follow-up row "Built-in agent eval suites and brief cost footer" (split from project 5 on 2026-10-29), which covers the five agents that exist (`expert`, `impact`, `catchup`, `oncall`, `standup`); the CI gate refuses PRs that drop any agent's score by more than 5 points.
- Wave 6: `nimbus audit calibration` against a seeded session history (100 user corrections across 5 agents) produces a per-agent Brier score and renders a 2-D calibration scatter in the Tauri dashboard
- Wave 6: the bias-detector diagnostic against a controlled fixture (seeded reviewer-recommendation history with a known skew) correctly identifies the gender / recency / seniority / coverage axis the skew is on, with no false positive on a balanced fixture
- Wave 6: `nimbus audit refusals` lists every refusal of the seeded session with reason code and originating query; contesting a refusal (`--contest <refusal-id>`) opens the would-be tool call for the user to inspect
