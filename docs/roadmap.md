# Nimbus Roadmap

This document is the authoritative roadmap for Nimbus. [`README.md`](./README.md) carries a summary; this file is the index, and its pages in `docs/roadmap/`, one per phase, contain acceptance criteria, inter-phase dependencies, and the reasoning behind sequencing decisions.

> **Scope.** This file covers the **gateway** — what Nimbus can do — **and the order in which that capability reaches a human.** Both live here on purpose: which surface should exist next is a product question, and splitting it into a second sequencing document only produced two files claiming the same authority. Each surface's own detail lives in its repo's `ROADMAP.md`; the width of the client surface — which RPCs are exposed — is owned by [`nimbus-client/ROADMAP.md`](https://github.com/nimbus-agent/nimbus-client/blob/main/ROADMAP.md). How the ecosystem fits together is described at org level in [`ECOSYSTEM.md`](https://github.com/nimbus-agent/.github/blob/main/ECOSYSTEM.md).

Phases are thematic, not calendar-bound. A phase begins when its dependencies are met and ends when its acceptance criteria pass — not at a quarter boundary. Phases may overlap when deliverables are independent.

**Design docs named on these pages are file names, not links.** Every delivered plan, spec and design review under `docs/superpowers/` was pruned from `HEAD` on 2026-09-11, and the later ones on 2026-12-28, once the work had shipped; the durable content lives in [`architecture.md`](./architecture.md), [`SECURITY-INVARIANTS.md`](./SECURITY-INVARIANTS.md) and [`cli-reference.md`](./cli-reference.md). The originals remain in git history — `git log --diff-filter=D -- docs/superpowers/` finds the prune commit, and `git show <sha>^:docs/superpowers/specs/<name>` reads one.

> **Last updated:** 2026-12-30 — an incident record lists every deployment that may matter, with the reasons for and against each ([Phase 17](./roadmap/phase-17-the-on-call-copilot.md#wave-3--mitigate-with-confidence)), a proposal gives those reasons where it printed a number, and the owner can mark which one was the cause. The same day, the tickets, pull requests and builds of Azure DevOps are read, like Jira's, Linear's and GitHub's, and its tickets are changed with an approval (item 2 of the [work trackers](./roadmap/work-trackers.md#work-trackers-beyond-jira-and-linear)), GitHub's own security alerts are in `nimbus security`, and the threats Amazon GuardDuty found are in `nimbus posture`, and the severe ones open an incident record by themselves (I75), and what AWS Security Hub reports is in both, the first parts of security findings (item 2 of [Connectors for DevOps, SecOps and FinOps teams](./roadmap/devops-secops-finops-connectors.md#connectors-for-devops-secops-and-finops-teams)). Before it, the same day, a severe alert of Prometheus, Grafana or Datadog, or a CloudWatch alarm linked to a service, opens an incident record, one per outage, and their alerts are in the index (Prometheus with Alertmanager 2026-12-29, the others 2026-12-30), the first part of [Connectors for DevOps, SecOps and FinOps teams](./roadmap/devops-secops-finops-connectors.md#connectors-for-devops-secops-and-finops-teams). Before it, 2026-12-27, monday.com is connected, with reading and five approved writes (released in 12.23.0), Discord reads 90 days of messages, the Google Photos connector is removed (Google withdrew the read permission), deployments recorded with `nimbus deploy annotate` count for lead time and change failure rate, and [work trackers beyond Jira and Linear](./roadmap/work-trackers.md#work-trackers-beyond-jira-and-linear) are in the plan (2026-12-25). Before it, 2026-12-23, **Phase 12 Wave 3, `nimbus incident security` (its row below, ✅)**: a brief on one security incident, with the indicators in it, the related sign-in events, the services it touches and what to run next. Under it, **Okta and FireHydrant (their rows below)**: the security events of the Okta log in a table no search, model or outside agent reads (I73), FireHydrant incidents in the index, and four writes a person approves. Before it, **Phase 12 Wave 4, least privilege for AWS (the row below)**: a sync reads what AWS IAM grants and when each permission was last used, `nimbus access unused` says which nobody used, and `nimbus access draft` opens a pull request that takes them out of the Terraform (I72). Before it, **Phase 12 Wave 4, supply chain (the `nimbus supply-chain` row below, ✅)**: the brief says what changed since a listed repository's last release, which files and dependencies are attested, and which license breaks the owner's rule. Under it a daily sync reads the listed repositories' release, dependency changes, package list and build provenance, and checks every signature on this machine (invariant I70). Earlier the same day, **Phase 12 Wave 5, just-in-time credentials (the row below, now ✅)**: each Terraform and CloudFormation run can get its own temporary AWS credential, from AWS STS (slice 1) or HashiCorp Vault (slice 2), and never the stored key (invariant I68); and **honeytokens (the row below, ✅)**: `nimbus honeytoken plant` puts fake credentials in a local file, and Nimbus refuses, audits and alerts on one wherever it passes (invariant I69). Before it, 2026-12-22, **Wave 5, just-in-time credentials slice 1**: infrastructure runs can use a temporary AWS credential instead of the stored key (invariant I68). Earlier the same day, **customer-data guard slice 4 (the provenance-aware escalation row below, now ✅; the guard is complete)**: a mail send or draft through Nimbus that holds customer data from a record not every recipient is in needs the owner's typed approval, names the records it came from, and is never approved by a standing rule or a delegate. Earlier the same day, **slice 3 (the taint-barrier row below, ✅)**: `nimbus guard install` adds a git pre-commit hook that blocks a commit adding customer data the guard knows, fail-closed, and `nimbus guard allow` lets one commit through for exactly the records the owner approves at the terminal. Earlier the same day, **slice 2**: agents (MCP clients and every connection that is not the owner's CLI, desktop or editor, plus the HTTP API) get stand-ins in place of customer identifiers (invariant I67), `nimbus guard reveal` lifts that for one item's values, wherever they appear, after the owner's typed approval, streamed replies are masked a line at a time, and a stand-in sent back is refused. Earlier, on 2026-12-21, **Phase 12 Wave 5, `nimbus panic` (the Wave 5 row below)**: one audited gateway operation that stops the LAN listener and ChatOps, deletes every HTTP bearer, revokes every delegation, grant and LAN pairing and rotates the identity and signing keys, with a panic card (`--plan`), `nimbus team revoke-peer` and `nimbus policy freeze` (schema V118). Earlier the same day, filesystem v2 began pruning stale `code_symbol` rows (the Wave 3.5 row below), and Wave 5 is Phase 12's next project (owner ruling 2026-12-21). Before it, **Phase 12 slice 9 (the excellence security lane) closes the application-security project** (slices 1–9, 2026-12-13 → 2026-12-21): `nimbus excellence` gains a `## Security` section, each declared service's open critical and high findings (deduplicated across scanners) and its oldest open critical, with `no scanner data` instead of 0. Owner ruling 2026-12-21: the lane is filled only for the owner's local CLI; on HTTP, MCP and ChatOps it is withheld and no finding is read, and a filled brief is delivered to the caller alone and synthesized by a local model only. Phase 12's other waves stay open. Earlier, on 2026-12-20, slice 8: **Phase 12 Wave 3.5, slice 8 (deps-watch and `nimbus deps audit-history`, #2452)**: after each GitHub sync, every newly seen open dependency-bot PR is scored from the local index only and, at or above `[deps] watch_threshold`, listed in the morning briefing's new `deps` section labelled by owning team (schema V117 `deps_watch_marker`; D53 now keeps the deps-watch files off the network); `nimbus deps audit-history <pkg>` (IPC `deps.auditHistory`) shows each version of a package per repository, its span and the incidents after it. Earlier the same day, **Phase 12 Wave 3.5, slice 7 (`nimbus deps update`, #2449)**: each open Dependabot or Renovate PR the index holds gets a brief (the files in your code that import the package, the open findings the bump fixes, what is known at the target version, past bumps with reverts and incidents, this PR's CI, open upstream issues) and a risk score over the factors that are known, `unknown` when too few are; at most five GitHub issue searches per run leave the machine, each through a read-only executor and the egress ledger, never in one of your own repositories and only on github.com (new invariant I66, static rule D53; connectors 0.26.0's `github_issue_search`); `--offline` makes none; local socket only. ("Its row" and "the row below" mean the row on that phase's page.) The notes before it: [earlier update notes](./roadmap/earlier-update-notes.md).

## Guiding Principles

Every roadmap decision is evaluated against the project's non-negotiables:

1. **Local-first** — machine is the source of truth; cloud is a connector
2. **HITL is structural** — consent gate is in the executor, not the prompt; cannot be bypassed or reasoned around
3. **No plaintext credentials** — Vault only (Windows DPAPI / macOS Keychain / Linux libsecret, or on Linux, only when the owner chooses it, the encrypted sealed file, I71); never in logs or config. A secret crosses IPC only on a local connection that has completed the gateway's key-file proof (I62), and only to or from the gateway, the only Vault writer.
4. **MCP as connector standard** — the Engine never calls cloud APIs directly
5. **Platform equality** — Windows, macOS, and Linux are equally supported in every phase
6. **No feature creep across phases** — do not implement Phase N+1 features while Phase N is active
7. **Built for professionals** — every feature is evaluated through the lens of an engineer who builds or runs production systems: a developer, a DevOps, SRE or platform engineer, a FinOps practitioner, or a security practitioner; consumer-oriented affordances are out of scope

## Direction

> **Recorded 2026-11-12** (owner rulings OR-ECO-1 to OR-ECO-8, listed at the end of this section). It says what Nimbus leads with, who it serves and in what order. It removes nothing: every planned phase and row stays, and, since 2026-11-26, the build order is the phase number ([Build order](#build-order)). Where it describes something that is not built, it says "planned".

**What Nimbus is for.** Nimbus is the trust layer between AI agents and engineering systems. An agent, Nimbus's own or any other, can get private context from the local index, and every write it sends through Nimbus is held at a gate where the owner sees a typed preview and approves it. An outside agent can propose the writes the model can, once the owner approves each for agents by name; the Slack direct message and the four security-triage writes stay out ([Phase 28](./roadmap/phase-28-the-agent-door.md#phase-28--the-agent-door)). Every action Nimbus dispatches is recorded in a hash-chained ledger the owner can check. Nimbus runs on one engineer's machine today; running it on a server a team owns is planned ([Phase 19](./roadmap/phase-19-the-platform-layer.md#team-server)).

**Why this lead.** Nimbus does not control model quality and does not compete on it. What it has is the index, the consent gate, the egress ledger and the sandbox. The agents engineers use every day are coding agents and chat bots; making those safer and better informed is worth more than a better built-in agent. On-call, cost and developer work are packs on that core, not separate products.

**Who it will serve, and what each has today.**

| Audience | Planned | Today |
|---|---|---|
| Developers | Their coding agent gets the organisation's context and a safe way to act ([Phase 28](./roadmap/phase-28-the-agent-door.md#phase-28--the-agent-door)) | The MCP server's read tools, and a write door for a subset of action types |
| DevOps, SRE and platform teams | A team server that holds the production credentials, answers in chat and takes approvals there ([Phase 19](./roadmap/phase-19-the-platform-layer.md#team-server)) | A personal gateway, the Slack and Teams bot, and the on-call work (shipped with S4) |
| Security teams | One place for the findings of every scanner and cloud, each with its owner and the change behind it ([order of work](./roadmap/devops-secops-finops-connectors.md)) | `nimbus security` and `nimbus posture` over the scanners, GitHub's alerts, Amazon GuardDuty and AWS Security Hub, a brief for one security incident, an incident record for a severe threat, supply chain and AWS access reviews, and the SecOps pack |
| FinOps practitioners | Spend joined to the deploy, the pull request and the owner ([Phase 7](./roadmap/phase-07-the-cost-pack.md#phase-7--the-cost-pack)) | Vantage, Kubecost, OpenCost and cloud billing data, and `nimbus cost why`, which names the deploy, the pull request and the owning service ([Phase 7](./roadmap/phase-07-the-cost-pack.md#phase-7--the-cost-pack)) |

**The shape.** Five parts, each with its state beside it:

- **Core** — the index, the consent gate, the egress ledger and the sandbox. Shipped.
- **Doors** — how a person or an agent reaches the core: the terminal (shipped), chat on Slack and Teams (shipped), the editor extension (shipped), the browser extension (shipped), the desktop app (in each release since v12.5.0, unsigned and labelled experimental), and the agent door, which is the MCP server (shipped: the read tools, and the connector writes the owner approved for agents by name; [Phase 28](./roadmap/phase-28-the-agent-door.md#phase-28--the-agent-door)).
- **Packs** — what a role gets on top. The role-pack mechanism is shipped with five packs: Product, DevOps, SecOps, Developer and FinOps. The Ops work is shipped (Phases 10 and 17).
- **Shapes** — a personal gateway (shipped) and a team server (planned, Phase 19).
- **Ecosystem** — the registry, the SDKs and the connectors. The mechanisms are shipped; the official registry is served from GitHub Pages with one extension, and its own address is not live yet ([Owner's open items](#owners-open-items)).

**Order.** The phase number is the build order (owner ruling 2026-11-26; [Build order](#build-order)).

1. **Now** — Phase 12, Security Engineering, is in progress, and Phase 7, the Cost Pack, stays open. S4 closed on 2026-11-26 (the agent door, Phase 28, was its last project); the owner's [Reach](./roadmap/reach.md#reach-the-owners-track) track continues beside the next phase.
2. **Next** — 13 AI Engineering Loop, 14 Agent Evolution, 15 Vertical Personas, 16 Sovereign Mesh and 18 Mobile Companion. 8 Engineering Excellence and 9 Desktop Distribution are complete, and 11 Compliance Receipts is deferred. Everything a single engineer can do alone comes first, so that Nimbus spreads person by person.
3. **Then the team band** — 19 The Platform Layer, with the team server (the former spine slot S5 is gone), 20 Enterprise and 21 Cross-Organizational Federation.
4. **Later** — 22 Ambient Surfaces and 23 Personal & Household Federation, then the research phases 24, 25, 26, 27, 29, 30 and 31. Phases 9.5, 9.7, 10, 17 and 28 are complete and keep their numbers.

**What does not change yet.** The README headline, the docs site, the repository description and every listing keep describing what ships today. The agent door has shipped; they change when its copy is released, which is held in [`launch-messaging.md`](./launch-messaging.md). That is the first row of Phase 7 (*Launch the agent-door copy*), and it is the owner's act.

**Honest bounds.** The gate guards what passes through it: an agent that holds its own credentials can act outside Nimbus. The ledger records the actions Nimbus dispatches, not raw network traffic. Nothing in this section removes either bound.

**The owner's rulings of 2026-11-12.**

- **OR-ECO-1** — the goal is widely used open source; adoption comes before money.
- **OR-ECO-2** — within three months the owner posts and replies in public, talks to five to ten early users, and pays for code-signing certificates and registry hosting ([Reach](./roadmap/reach.md#reach-the-owners-track)).
- **OR-ECO-3** — a team server: an always-on, self-hosted server a whole team shares. There is still no Nimbus-operated cloud.
- **OR-ECO-4** — Nimbus leads as the trust layer for agents, in place of "on-call intelligence".
- **OR-ECO-5** — no cuts: shown four bundles of phases and rows that could be removed, the owner removed none.
- **OR-ECO-6** — five repositories that held only a vision and a build prompt are retired; status-page and post-mortem drafts become gateway commands ([§ Client surfaces](./roadmap/client-surfaces.md#client-surfaces)).
- **OR-ECO-7** — everything open: no feature tiers ([§ Open Source](#open-source)).
- **OR-ECO-8** — the agent door is the next project inside S4; S4's exit condition grows by one.

**The owner's rulings of 2026-11-26.** The goal after S4 is more users: grow what ONE engineer can do alone first, so Nimbus spreads person by person, and bring the team features later as the business offer.

- **S5 removed.** The Team Server (spine slot S5) felt too big for now. The slot is gone and the team server is folded into Phase 19, The Platform Layer, in the team band.
- **The phase number is the build order.** There are no spine slots from now on, and no new slot is opened. Done phases keep their numbers (1, 2, 3, 3.5, 4, 5, 6, 9.5, 9.7, 10, 17, 28); open phases are numbered from 7 in the order they are built. The mapping from the earlier numbers is in [Build order](#build-order), and each renumbered heading carries a *formerly* note.
- **The business is support and hosting, and everything stays open.** OR-ECO-7 stands: no feature tiers.
- **Desktop Distribution (then Phase 18) is the last step before the team band.** *Superseded 2026-11-30: it moved up to Phase 9.*
- **The editor approves nothing for now.** The editor extension shows agent proposals read-only; approval happens in the terminal or the desktop app. The owner may reconsider this with collaboration features ([Client surfaces](./roadmap/client-surfaces.md#client-surfaces)).
- **The browser extension grows in two steps.** It adds the deploy-risk advisor and the on-call brief now, and PR pre-review and incident records now that Phase 8's two HTTP routes have shipped ([Client surfaces](./roadmap/client-surfaces.md#client-surfaces)).

**The owner's rulings of 2026-11-30.** The same goal, more users one engineer at a time, applied to the order and the content of the planned phases. The numbers were renumbered so that the phase number stays the build order; every moved heading keeps its earlier anchors and says what it was.

- **Desktop Distribution moves up to Phase 9** (from 18). The desktop app is built; signed installers are the cheapest way left to reach people who do not use a terminal. It waits on the owner's signing certificates ([Reach](./roadmap/reach.md#reach-the-owners-track)).
- **Compliance Receipts moves up to Phase 11** (from 12). It is what lets an engineer get Nimbus approved at work, and its SOC2 pilot needs only shipped substrate: the audit chain, the egress ledger, and signed extensions with their provenance. The EAF format and its verifier are built inside the phase. The EU AI Act framework, which needs model-weight evidence, moves to Phase 13.
- **Security Engineering becomes Phase 12 and the AI Engineering Loop Phase 13.** Each closes on its built-in agents and the connectors those agents need; which connectors is decided when the phase opens. The rest of each vendor roster is community-extension-leaning and does not gate the phase.
- **Phase 8 is trimmed to the single-engineer core (✅ closed 2026-12-02).** It closes on the service catalog (Backstage first) and the file → service → team lookup (the original `code_symbol → service → team` scope was superseded by the 2026-12-02 owner ruling; the graph chain is in [Stretch](./roadmap/phase-08-engineering-excellence.md#phase-8-stretch)), the feature-flag work, `nimbus excellence`, the two HTTP routes the browser extension needs, and the three cost rows. Its team-shaped rows (the DORA vendors, developer-experience surveys, the SLO forecaster, the cross-team dependency graph, the team policy library) move to Phase 19; its other single-engineer rows move to its Stretch, and Cortex, OpsLevel and Port join its long-tail community extensions. Nothing is deleted (OR-ECO-5 stands).
- **The rest keep their order and move by one:** Agent Evolution 14, Vertical Personas 15, Sovereign Mesh 16, Mobile Companion 18.

<a id="commercial-roadmap"></a>

## Open Source

Everything Nimbus does ships in the open core: the gateway and the CLI under AGPL-3.0, the SDK and the client under MIT. There are no feature tiers (owner ruling OR-ECO-7, 2026-11-12). The team features of Phase 6, the team server, SSO and SCIM, policy and audit export are all open. Until that date this section was a commercial tier table.

- **Support and sponsorship.** The project accepts sponsorship, and the maintainers may offer paid support and an SLA as a service. Neither buys a feature.
- **Licence.** A commercial licence is available to organisations that cannot use the AGPL, for example to embed Nimbus in a product — contact the maintainers.

**Audiences the proof phases serve (the consequence of Phases 24–27, 29 and 30, not a parallel product line).** The proof layer serves constituencies the engineer-tool competitors structurally don't address: the **CISO / GRC auditor**, who installs the read-only *Auditor-in-a-Box* profile (HTTP write surface disabled via `I13`, no HITL-eligible actions, `I16`-signed) and runs `eaf-verify` against the fleet — receiving signed egress ledgers, never content, subject to the same `I17` per-peer grant/role/consent filter as any federated query — and the **cyber / E&O insurer**, for whom a signed, externally-anchorable record that no remote inference host was contacted measurably lowers modeled exfiltration loss (the actuarial-adoption leg is an outside-the-codebase bet, like the S — Standards track's adoption framing). The profile is a read-only *profile* of the Phase 20 and 12 substrate, not a parallel engineering line. Nimbus meters nothing: inference runs on the owner's own hardware or under the owner's own provider key. Air-gapped / SCIF deployments reuse the existing Phase 20 air-gapped bundle + clean-room topology. (MSP white-label consoles and BYO-Index OEM are deliberately *not* pursued as wedges — they are me-too surfaces a cloud vendor can match.)

## Status Overview

| Phase | Theme | Status |
|---|---|---|
| [Phase 1](./roadmap/phase-01-foundation.md) | Foundation | ✅ Complete |
| [Phase 2](./roadmap/phase-02-the-bridge.md) | The Bridge | ✅ Complete |
| [Phase 3](./roadmap/phase-03-intelligence.md) | Intelligence | ✅ Complete |
| [Phase 3.5](./roadmap/phase-03.5-observability.md) | Observability & Developer Experience | ✅ Complete |
| [Phase 4](./roadmap/phase-04-presence.md) | Presence | ✅ Complete |
| [Phase 5](./roadmap/phase-05-the-extended-surface.md) | The Extended Surface | ✅ Complete |
| [Phase 6](./roadmap/phase-06-team.md) | Team | ✅ Complete |
| [Phase 7](./roadmap/phase-07-the-cost-pack.md) | The Cost Pack | In progress — every cost slice shipped; the owner's launch of the agent-door copy and GCP's FOCUS export (still in preview) are open |
| [Phase 8](./roadmap/phase-08-engineering-excellence.md) | Engineering Excellence | ✅ Complete (2026-12-02) |
| [Phase 8.5](./roadmap/phase-08.5-contextual-surfaces.md) | Contextual Surfaces | ✅ Complete (2026-12-02 → 2026-12-06) — lookup, fetch, the `editor` connection kind and reviews you receive shipped 2026-12-03; the egress feed, the search window, the consent history and the item cursor 2026-12-04; session titles and pins, refusing undeclared audit reads and gating the audit-derived routes 2026-12-06 |
| [Phase 9](./roadmap/phase-09-desktop-distribution.md) | Desktop Distribution | ✅ Complete (2026-12-06 → 2026-12-13) — slices 1 to 6, 7a, 7b, 7c-1 and 7c-2 and three Windows smoke passes; the desktop app is in each release since v12.5.0, unsigned and labelled experimental; signing is a [separate owner item](./roadmap/desktop-code-signing.md#desktop-code-signing-a-separate-owner-item) |
| [Phase 9.5](./roadmap/phase-09.5-marketplace-registry.md) | Marketplace Registry | ✅ Complete (2026-11-04) — all seven projects: project 1 (registry protocol and client, I44) ✅ 2026-10-18; project 2 (publishing) ✅ 2026-10-23; project 3 (trust layer, I48) ✅ 2026-10-27 in 5 PRs; project 4 (dependencies and starter packs) ✅ 2026-10-29 in 5 PRs; project 5 (`nimbus eval`, I49) ✅ 2026-10-30 in 5 PRs; project 6 (the quality layer, I51, I52) ✅ 2026-11-03 in 12 PRs; project 7 (author onboarding) ✅ 2026-11-04 in 4 PRs. The owner's non-buildable items and the open acceptance criteria are listed in [Owner's open items](#owners-open-items); the buildable remainders are in [Carried into S4](./roadmap/carried-into-s4.md#carried-into-s4) |
| [Phase 10](./roadmap/phase-10-the-autonomous-agent.md) | The Autonomous Agent | ✅ Complete (2026-11-26, with S4; the LoRA rows moved to Phase 14 and the cost rows to Phase 7) |
| [Phase 11](./roadmap/phase-11-compliance-receipts.md) | Compliance Receipts | Deferred until users ask (owner ruling 2026-12-13) |
| [Phase 12](./roadmap/phase-12-security-engineering.md) | Security Engineering | In progress (2026-12-13 → present; the application-security project, slices 1–9, shipped 2026-12-13 → 2026-12-21; Waves 3.5 and 5 are complete; Waves 2 to 4 have their briefs, `nimbus posture`, `nimbus incident security` and `nimbus supply-chain`, with other connectors and least-privilege for Okta open) |
| [Phase 13](./roadmap/phase-13-ai-engineering-loop.md) | AI Engineering Loop | Planned |
| [Phase 14](./roadmap/phase-14-agent-evolution.md) | Agent Evolution / AI v2 | Planned |
| [Phase 15](./roadmap/phase-15-vertical-personas.md) | Vertical Personas | Planned |
| [Phase 16](./roadmap/phase-16-sovereign-mesh.md) | Sovereign Mesh | Planned |
| [Phase 17](./roadmap/phase-17-the-on-call-copilot.md) | The On-Call Copilot | ✅ Complete (2026-11-26, with S4; the signed mobile approval moved to Phase 16, team skill packs to Phase 19) |
| [Phase 18](./roadmap/phase-18-mobile-companion.md) | Mobile Companion | Planned |
| [Phase 19](./roadmap/phase-19-the-platform-layer.md) | The Platform Layer (with the Team Server) | Planned |
| [Phase 20](./roadmap/phase-20-enterprise.md) | Enterprise | Planned |
| [Phase 21](./roadmap/phase-21-cross-organizational-federation.md) | Cross-Organizational Federation | Planned |
| [Phase 22](./roadmap/phase-22-ambient-surfaces.md) | Ambient Surfaces | Planned |
| [Phase 23](./roadmap/phase-23-personal-and-household-federation.md) | Personal & Household Federation | Planned |
| [Phase 24](./roadmap/phase-24-sovereign-trust-substrate.md) | Sovereign Trust Substrate | Planned |
| [Phase 25](./roadmap/phase-25-the-proof-layer.md) | The Proof Layer (Verifiable Negatives) | Planned |
| [Phase 26](./roadmap/phase-26-inert-to-injection.md) | Inert to Injection (The Unexfiltratable Agent) | Planned |
| [Phase 27](./roadmap/phase-27-agent-archaeology.md) | Agent Archaeology | Planned |
| [Phase 28](./roadmap/phase-28-the-agent-door.md) | The Agent Door | ✅ Closed 2026-11-26 (inside S4; AD1–AD8, acceptance A6 met) |
| [Phase 29](./roadmap/phase-29-confidential-mesh-compute.md) | Confidential Mesh Compute | Planned |
| [Phase 30](./roadmap/phase-30-provable-governance.md) | Provable Governance | Planned |
| [Phase 31](./roadmap/phase-31-the-agent-society.md) | The Agent Society | Planned |

**Current build position:** **Phase 12, Security Engineering**, is in progress (its first project, application security, shipped as slices 1–9, 2026-12-13 → 2026-12-21: the findings store, `nimbus security`, Trivy, GitGuardian, triage, bot-PR indexing, `nimbus deps update`, deps-watch and `audit-history`, and the excellence security lane; Waves 3.5 and 5 are complete, and Waves 2 to 4 have their briefs, `nimbus posture`, `nimbus incident security` and `nimbus supply-chain`, with other connectors and least-privilege for Okta open). [Phase 11, Compliance Receipts](./roadmap/phase-11-compliance-receipts.md#phase-11--compliance-receipts), is deferred until users ask for it (owner ruling 2026-12-13: it is groundwork for adoption, not something anyone needs today). [Phase 9, Desktop Distribution](./roadmap/phase-09-desktop-distribution.md#phase-9--desktop-distribution), is ✅ complete (2026-12-06 → 2026-12-13), unsigned and labelled experimental; its signing rows are a [separate owner item](./roadmap/desktop-code-signing.md#desktop-code-signing-a-separate-owner-item). [Phase 8.5, Contextual Surfaces](./roadmap/phase-08.5-contextual-surfaces.md#phase-85--contextual-surfaces), is ✅ complete (2026-12-02 → 2026-12-06), and [Phase 8](./roadmap/phase-08-engineering-excellence.md#phase-8--engineering-excellence) ✅ complete (2026-11-30 → 2026-12-02). **Phase 7, the Cost Pack**, is still open (every cost slice shipped, the last of them, the AWS Cost Explorer fallback, the Azure cost sources and the Jenkins machine-cost split, on 2026-12-02; the owner's launch of the agent-door copy and GCP's FOCUS export (still in preview) are open). The phase number is the build order (owner ruling 2026-11-26): after Phase 9 come 12 and on in number order, with 11 deferred until users ask (renumbered 2026-11-30: 9 is now Desktop Distribution and 11 Compliance Receipts; 8.5, Contextual Surfaces, proposed 2026-12-02), see [Build order](#build-order). [Spine S4 — Autonomous Agent](./roadmap/s4-autonomous-agent.md#spine-s4) is ✅ complete (2026-11-04 → 2026-11-26); the spine slots S1 to S4 are shipped records, and slots S5 to S7 no longer exist. [Spine S3 — Open Surface](./roadmap/s3-open-surface.md#spine-s3) is ✅ complete (2026-10-11 → 2026-11-04): it closed when the seventh [Phase 9.5](./roadmap/phase-09.5-marketplace-registry.md#phase-95--marketplace-registry) project, author onboarding, shipped its fourth PR on 2026-11-04. Before S3, [Spine S2 — Local Compute Fleet](./roadmap/s2-local-compute-fleet.md#spine-s2) closed 2026-10-10 (opened 2026-08-21), and the [pre-S3 close-out](./roadmap/pre-s3-close-out.md#pre-s3-close-out) finished the same day with E, the OS notification backend. [Spine S1 — Local Brain](./roadmap/s1-local-brain.md#spine-s1) is ✅ complete (2026-06-20 → 2026-08-20). "Planned" above means "not yet built"; the order of the planned phases is their number.

## Build order

> **Recorded 2026-11-26 (owner ruling).** The phase number is the build order. There are no spine slots (S1 to S4 are shipped records; S5, S6 and S7 never opened and no longer exist), and a new phase takes the number of the place where it will be built. Done phases keep their numbers. The goal behind the order is more users: first what one engineer can do alone, then the team and the business offer.

The mapping from the numbers used before 2026-11-26 is below; every renumbered heading also carries a *formerly Phase N* line and keeps its old anchor.

| Phase | Name | 2026-11-26 to 2026-11-30 | Before 2026-11-26 | Why here |
|---|---|---|---|---|
| 7 | [The Cost Pack](./roadmap/phase-07-the-cost-pack.md#phase-7--the-cost-pack) | 7 | 30 | The smallest phase; builds on the shipped Vantage, Kubecost and OpenCost connectors; a new audience with no new mechanism. Its first row is the owner's launch of the agent-door copy |
| 8 | [Engineering Excellence](./roadmap/phase-08-engineering-excellence.md#phase-8--engineering-excellence) | 8 | 7 | The single-engineer core (owner ruling 2026-11-30): the service catalog Phases 12 and 13 depend on, the feature-flag work, `nimbus excellence`, the two HTTP routes the browser extension needs, and the three cost rows. Its team-shaped rows moved to Phase 19. ✅ Complete 2026-12-02 |
| 8.5 | [Contextual Surfaces](./roadmap/phase-08.5-contextual-surfaces.md#phase-85--contextual-surfaces) | new | new | Proposed by the owner 2026-12-02: the gateway work the editor waits on (item lookup and fetch over IPC, reviews you receive, an `editor` connection kind). Small, mostly reuse of shipped code; numbered 8.5 so no open phase is renumbered. ✅ Complete 2026-12-06 |
| 9 | [Desktop Distribution](./roadmap/phase-09-desktop-distribution.md#phase-9--desktop-distribution) | 18 | 13 | Moved up 2026-11-30 (owner ruling): the desktop app is built, and signed installers are the cheapest way to reach people who do not use a terminal. ✅ Complete 2026-12-13, unsigned: signing was ruled out of the phase on 2026-12-11 and moved to Phase 12 |
| 9.5, 9.7, 10 | [Marketplace Registry](./roadmap/phase-09.5-marketplace-registry.md#phase-95--marketplace-registry), [Connector Write-Enablement](./roadmap/phase-09.7-connector-write-enablement.md#phase-97--connector-write-enablement-the-acting-roster), [The Autonomous Agent](./roadmap/phase-10-the-autonomous-agent.md#phase-10--the-autonomous-agent) | unchanged | unchanged | Complete |
| 11 | [Compliance Receipts](./roadmap/phase-11-compliance-receipts.md#phase-11--compliance-receipts) | 12 | 12.5 | Moved up 2026-11-30 (owner ruling): it unblocks a work install, and its SOC2 pilot needs only shipped substrate. The EU AI Act framework moved to Phase 13. **Deferred 2026-12-13 (owner ruling) until users ask for it**: it is groundwork for adoption, so Phase 12 is built first |
| 12 | [Security Engineering](./roadmap/phase-12-security-engineering.md#phase-12--security-engineering) | 9 | 8 | A new audience; depends on Phase 8's service catalog. Closes on its built-in agents and the connectors they need; the long tail is community extensions |
| 13 | [AI Engineering Loop](./roadmap/phase-13-ai-engineering-loop.md#phase-13--ai-engineering-loop) | 11 | 9 | Depends on Phase 8's service catalog. Closes on its built-in agents and the connectors they need; the long tail is community extensions |
| 14 | [Agent Evolution / AI v2](./roadmap/phase-14-agent-evolution.md#phase-14--agent-evolution--ai-v2) | 13 | 14 | More that a single user can do (the open rows) |
| 15 | [Vertical Personas](./roadmap/phase-15-vertical-personas.md#phase-15--vertical-personas) | 14 | 18 | Audiences beyond developers |
| 16 | [Sovereign Mesh](./roadmap/phase-16-sovereign-mesh.md#phase-16--sovereign-mesh) | 15 | 11 | One person across devices |
| 17 | [The On-Call Copilot](./roadmap/phase-17-the-on-call-copilot.md#phase-17--the-on-call-copilot) | unchanged | unchanged | Complete |
| 18 | [Mobile Companion](./roadmap/phase-18-mobile-companion.md#phase-18--mobile-companion) | 16 | 13.5 | Depends on Phase 16 (mesh addressing) |
| 19 | [The Platform Layer](./roadmap/phase-19-the-platform-layer.md#phase-19--the-platform-layer), with the [team server](./roadmap/phase-19-the-platform-layer.md#team-server) | 19 | 16, and 29 folded in | The team and business band starts here |
| 20 | [Enterprise](./roadmap/phase-20-enterprise.md#phase-20--enterprise) | 20 | 12 | Team band |
| 21 | [Cross-Organizational Federation](./roadmap/phase-21-cross-organizational-federation.md#phase-21--cross-organizational-federation-the-global-mesh) | 21 | 15 | Team band |
| 22 | [Ambient Surfaces](./roadmap/phase-22-ambient-surfaces.md#phase-22--ambient-surfaces) | 22 | 19 | Consumer-leaning |
| 23 | [Personal & Household Federation](./roadmap/phase-23-personal-and-household-federation.md#phase-23--personal--household-federation) | 23 | 20 | Consumer-leaning |
| 24, 25, 26, 27 | [Sovereign Trust Substrate](./roadmap/phase-24-sovereign-trust-substrate.md#phase-24--sovereign-trust-substrate), [The Proof Layer](./roadmap/phase-25-the-proof-layer.md#phase-25--the-proof-layer-verifiable-negatives), [Inert to Injection](./roadmap/phase-26-inert-to-injection.md#phase-26--inert-to-injection-the-unexfiltratable-agent), [Agent Archaeology](./roadmap/phase-27-agent-archaeology.md#phase-27--agent-archaeology) | 24, 25, 26, 27 | 21, 22, 23, 24 | The research horizon (the Sovereign-Proof arc) |
| 28 | [The Agent Door](./roadmap/phase-28-the-agent-door.md#phase-28--the-agent-door) | unchanged | unchanged | Complete |
| 29, 30, 31 | [Confidential Mesh Compute](./roadmap/phase-29-confidential-mesh-compute.md#phase-29--confidential-mesh-compute), [Provable Governance](./roadmap/phase-30-provable-governance.md#phase-30--provable-governance), [The Agent Society](./roadmap/phase-31-the-agent-society.md#phase-31--the-agent-society) | 29, 30, 31 | 25, 26, 27 | The research horizon; 28 is taken by the done Agent Door |

Phases 1 to 6 are complete and unchanged. The old Phase 29, The Team Server, no longer exists as a phase: its rows and criteria are in [Phase 19](./roadmap/phase-19-the-platform-layer.md#team-server).

**What fixes the order.**

- Phases 12 and 13 need Phase 8's service catalog (ownership, scorecards).
- Phase 8.5 needed nothing open: the lookup and fetch it moved to IPC already shipped over HTTP. Its client methods shipped in `@nimbus-dev/client` 0.24.0, outside this file. ✅ Complete 2026-12-06.
- Phase 9 needed nothing else from this list. ✅ Complete 2026-12-13, unsigned and labelled experimental; its signing rows are a [separate owner item](./roadmap/desktop-code-signing.md#desktop-code-signing-a-separate-owner-item) and wait on the owner's certificates ([Reach](./roadmap/reach.md#reach-the-owners-track)).
- Phase 11 is deferred until users ask for it (owner ruling 2026-12-13). It needs only shipped substrate (the audit chain, the egress ledger, signed extensions and their provenance) plus the EAF format it builds itself; its EU AI Act framework moved to Phase 13, which owns the model-weight evidence it needs (owner ruling 2026-11-30).
- Phase 18 needs Phase 16 (peer addressing across networks and the push transport).
- The team band (19 to 21) needs Phase 8's service catalog and its automation-template library (a Phase 8 Stretch row since 2026-11-30, so it may land with Phase 19), and Phase 19 ships the *Docker image* and *Helm chart* rows itself (moved from Phase 20 on 2026-11-26; Phase 20's Kubernetes deployment builds on them).
- An Apple Developer Program enrollment is needed before the macOS notarization (Phase 9's, now a [separate owner item](./roadmap/desktop-code-signing.md#desktop-code-signing-a-separate-owner-item)), and again for Phase 18's iOS app; the enrollment is the owner's ([Reach](./roadmap/reach.md#reach-the-owners-track)).
- The research phases keep their own internal order (Phase 24 first, then 26, then the rest, see the arc's note) and mine their cheap primitives early; the egress ledger and `nimbus prove` came from there in S1 and the local fleet in S2.
- No phase is started because of its number alone: a phase begins when its dependencies are met, as always.

<a id="owners-open-items"></a>

### Owner's open items

Not buildable, and the owner's to complete: what remained of [Phase 9.5](./roadmap/phase-09.5-marketplace-registry.md#phase-95--marketplace-registry) when it and S3 closed on 2026-11-04. They were never part of S3's exit condition (owner ruling, 2026-10-18). Each source row keeps its text and points here.

- [ ] **Live `registry.nimbus-agent.dev` hosting** (from [§ Hosted Registry](./roadmap/phase-09.5-marketplace-registry.md#hosted-registry)) — the public instance as static files; the format, the client and the pull-request publish path shipped (projects 1 and 2), and [`registry-hosting.md`](./registry-hosting.md) carries the owner steps.
- [ ] **Verified Publisher tier: pricing and KYC** (from [§ Trust Layer](./roadmap/phase-09.5-marketplace-registry.md#trust-layer-verified-publishers)) — the badge and the trust feed that carries verified publishers shipped (trust layer PRs 3c and 5, 2026-10-27); the subscription, its price and the KYC and abuse-monitoring SLA did not.
- [ ] **20-extension grant program** (from [§ Author Onboarding](./roadmap/phase-09.5-marketplace-registry.md#author-onboarding)) — marketing budget, not code.
- [ ] **Curated starter packs in the official registry** (from [§ Private & Composable Registries](./roadmap/phase-09.5-marketplace-registry.md#private--composable-registries)) — the mechanism shipped (project 4 PR 4, 2026-10-29); publishing named packs such as a frontend or DevSecOps pack is a release of the official registry, which its protected signing environment approves.
- [x] **The official registry's liveness setup** (from [§ Quality Layer](./roadmap/phase-09.5-marketplace-registry.md#quality-layer)'s *Connector liveness checks* row) — done 2026-11-04: the official registry publishes a signed `liveness.json` every week.
- [ ] **The open Phase 9.5 acceptance criteria** (from [§ Phase 9.5 → Acceptance Criteria](./roadmap/phase-09.5-marketplace-registry.md#phase-95--marketplace-registry)) — `registry.nimbus-agent.dev` live with at least 30 extensions; `nimbus extension publish` round-tripping against that live registry; at least 5 Verified Publishers baked into a release; and the abuse-report and takedown flow exercised once against a deliberately misbehaving test extension within the agreed SLA. Each needs the hosting, the publishers or the moderation process above.

### Carried into S7

*Emptied 2026-11-26: spine slot S7 no longer exists (the phase number is the build order, see [Build order](#build-order)). Its four rows moved: *Full IaC drift* shipped (ticked in [Phase 10](./roadmap/phase-10-the-autonomous-agent.md#phase-10--the-autonomous-agent)); *Frontend RUM connectors and the web-vitals watcher* is in [Phase 8 Wave 2](./roadmap/phase-08-engineering-excellence.md#wave-2--dora--engineering-metrics); *Bedrock/SigV4 and a local OpenAI-compatible runtime* is in [Phase 14](./roadmap/phase-14-agent-evolution.md#stretch--bring-your-own-model-routing); *Reconcile or retire the ecosystem landscape* is in [Reach](./roadmap/reach.md#reach-the-owners-track).*

- [x] **Full IaC drift** (from [Phase 3 § Intentionally incomplete](./roadmap/phase-03-intelligence.md#intentionally-incomplete-follow-ups)) — Terraform state vs. live resource diff; Phase 3 ships hints only. Overlaps [Phase 10 § Stretch — Infrastructure-as-Agent](./roadmap/phase-10-the-autonomous-agent.md#phase-10--the-autonomous-agent)'s *Autonomous drift detection*. *(✅ 2026-11-26 sweep: `nimbus iac drift` (2026-11-18) and the accept row (OR-S4-DRIFT, 2026-11-23) shipped; see Phase 10 *Autonomous drift detection*.)*

## Active

> **Phase 7, the Cost Pack, is open** ([Phase 7](./roadmap/phase-07-the-cost-pack.md#phase-7--the-cost-pack)). [Spine S4 — Autonomous Agent](./roadmap/s4-autonomous-agent.md#spine-s4) closed on 2026-11-26 and its record is under [Shipped](#shipped). [Phase 8 Engineering Excellence](./roadmap/phase-08-engineering-excellence.md#phase-8--engineering-excellence) closed on 2026-12-02, [Phase 8.5 Contextual Surfaces](./roadmap/phase-08.5-contextual-surfaces.md#phase-85--contextual-surfaces) on 2026-12-06 and [Phase 9 Desktop Distribution](./roadmap/phase-09-desktop-distribution.md#phase-9--desktop-distribution) on 2026-12-13. The phase number is the build order, so [Phase 12 Security Engineering](./roadmap/phase-12-security-engineering.md#phase-12--security-engineering) is now in progress (the application-security project, slices 1–9, and Waves 3.5 and 5 have shipped; Waves 2 to 4 are open), followed by the rest in number order; [Phase 11 Compliance Receipts](./roadmap/phase-11-compliance-receipts.md#phase-11--compliance-receipts) waits until users ask for it ([Build order](#build-order)). There is no Team Server slot any more: the team server is part of [Phase 19](./roadmap/phase-19-the-platform-layer.md#team-server), in the team band. The first row of Phase 7 is the owner's: releasing the held agent-door copy.

## Shipped

- [Phase 1 — Foundation ✅](./roadmap/phase-01-foundation.md)
- [Phase 2 — The Bridge ✅](./roadmap/phase-02-the-bridge.md)
- [Phase 3 — Intelligence ✅](./roadmap/phase-03-intelligence.md)
- [Phase 3.5 — Observability & Developer Experience ✅](./roadmap/phase-03.5-observability.md)
- [Phase 4 — Presence ✅](./roadmap/phase-04-presence.md)
- [Phase 5 — The Extended Surface ✅](./roadmap/phase-05-the-extended-surface.md)
- <a id="phase-6--team"></a><a id="phase-6-team"></a><a id="deferred-from-phase-5"></a>[Phase 6 — Team ✅](./roadmap/phase-06-team.md)
- <a id="spine-s1"></a>[Spine S1 — Local Brain ✅](./roadmap/s1-local-brain.md)
- <a id="spine-s2"></a>[Spine S2 — Local Compute Fleet ✅](./roadmap/s2-local-compute-fleet.md)
- [Pre-S3 close-out](./roadmap/pre-s3-close-out.md)
- <a id="spine-s3"></a><a id="s3--open-surface"></a>[Spine S3 — Open Surface ✅](./roadmap/s3-open-surface.md)
- <a id="spine-s4"></a>[Spine S4 — Autonomous Agent ✅](./roadmap/s4-autonomous-agent.md)

## Planned

- <a id="phase-7-sequencing-spine"></a><a id="track-1--the-near-term-spine-build-order-s1--s7"></a><a id="track-1-the-near-term-spine-build-order-s1-s7"></a><a id="track-2--scale--surface"></a><a id="track-2-scale-surface"></a><a id="track-3--research-horizon"></a><a id="track-3-research-horizon"></a>[Phase 7+ Sequencing Spine (historical)](./roadmap/historical-sequencing-spine.md)
- <a id="phase-30--the-cost-pack"></a><a id="phase-30-the-cost-pack"></a>[Phase 7 — The Cost Pack](./roadmap/phase-07-the-cost-pack.md)
- <a id="phase-7--engineering-excellence"></a><a id="phase-7-engineering-excellence"></a><a id="carried-into-s5"></a><a id="phase-8-stretch"></a>[Phase 8 — Engineering Excellence](./roadmap/phase-08-engineering-excellence.md)
- [Hardening — proven local channel for secrets over IPC](./roadmap/local-secrets-channel.md)
- [Phase 8.5 — Contextual Surfaces](./roadmap/phase-08.5-contextual-surfaces.md)
- <a id="desktop-release-vehicle"></a><a id="phase-13--desktop-distribution"></a><a id="phase-13-desktop-distribution"></a><a id="phase-18--desktop-distribution"></a><a id="phase-18-desktop-distribution"></a>[Phase 9 — Desktop Distribution](./roadmap/phase-09-desktop-distribution.md)
- <a id="phase-95--marketplace-registry"></a>[Phase 9.5 — Marketplace Registry](./roadmap/phase-09.5-marketplace-registry.md)
- <a id="phase-97--connector-write-enablement-the-acting-roster"></a>[Phase 9.7 — Connector Write-Enablement (The Acting Roster)](./roadmap/phase-09.7-connector-write-enablement.md)
- <a id="phase-10--the-autonomous-agent"></a>[Phase 10 — The Autonomous Agent](./roadmap/phase-10-the-autonomous-agent.md)
- <a id="phase-125--compliance-receipts"></a><a id="phase-125-compliance-receipts"></a><a id="phase-12--compliance-receipts"></a><a id="phase-12-compliance-receipts"></a>[Phase 11 — Compliance Receipts](./roadmap/phase-11-compliance-receipts.md)
- <a id="phase-8--security-engineering"></a><a id="phase-8-security-engineering"></a><a id="phase-9--security-engineering"></a><a id="phase-9-security-engineering"></a>[Phase 12 — Security Engineering](./roadmap/phase-12-security-engineering.md)
- [Desktop code signing (a separate owner item)](./roadmap/desktop-code-signing.md)
- <a id="phase-9--ai-engineering-loop"></a><a id="phase-9-ai-engineering-loop"></a><a id="phase-11--ai-engineering-loop"></a><a id="phase-11-ai-engineering-loop"></a>[Phase 13 — AI Engineering Loop](./roadmap/phase-13-ai-engineering-loop.md)
- <a id="phase-13--agent-evolution--ai-v2"></a><a id="phase-13-agent-evolution-ai-v2"></a>[Phase 14 — Agent Evolution / AI v2](./roadmap/phase-14-agent-evolution.md)
- <a id="phase-18--vertical-personas"></a><a id="phase-18-vertical-personas"></a><a id="phase-14--vertical-personas"></a><a id="phase-14-vertical-personas"></a>[Phase 15 — Vertical Personas](./roadmap/phase-15-vertical-personas.md)
- <a id="phase-11--sovereign-mesh"></a><a id="phase-11-sovereign-mesh"></a><a id="phase-15--sovereign-mesh"></a><a id="phase-15-sovereign-mesh"></a>[Phase 16 — Sovereign Mesh](./roadmap/phase-16-sovereign-mesh.md)
- <a id="phase-17--the-on-call-copilot"></a>[Phase 17 — The On-Call Copilot](./roadmap/phase-17-the-on-call-copilot.md)
- <a id="phase-135--mobile-companion"></a><a id="phase-135-mobile-companion"></a><a id="phase-16--mobile-companion"></a><a id="phase-16-mobile-companion"></a>[Phase 18 — Mobile Companion](./roadmap/phase-18-mobile-companion.md)
- <a id="phase-16--the-platform-layer"></a><a id="phase-16-the-platform-layer"></a><a id="phase-19-team-engineering-metrics"></a><a id="phase-29--the-team-server"></a><a id="phase-29-the-team-server"></a>[Phase 19 — The Platform Layer](./roadmap/phase-19-the-platform-layer.md)
- <a id="phase-12--enterprise"></a><a id="phase-12-enterprise"></a>[Phase 20 — Enterprise](./roadmap/phase-20-enterprise.md)
- <a id="phase-15--cross-organizational-federation-the-global-mesh"></a><a id="phase-15-cross-organizational-federation-the-global-mesh"></a>[Phase 21 — Cross-Organizational Federation (The Global Mesh)](./roadmap/phase-21-cross-organizational-federation.md)
- <a id="phase-19--ambient-surfaces"></a><a id="phase-19-ambient-surfaces"></a>[Phase 22 — Ambient Surfaces](./roadmap/phase-22-ambient-surfaces.md)
- <a id="phase-20--personal--household-federation"></a><a id="phase-20-personal-household-federation"></a>[Phase 23 — Personal & Household Federation](./roadmap/phase-23-personal-and-household-federation.md)
- <a id="phase-21--sovereign-trust-substrate"></a><a id="phase-21-sovereign-trust-substrate"></a>[Phase 24 — Sovereign Trust Substrate](./roadmap/phase-24-sovereign-trust-substrate.md)
- <a id="phase-22--the-proof-layer-verifiable-negatives"></a><a id="phase-22-the-proof-layer-verifiable-negatives"></a>[Phase 25 — The Proof Layer (Verifiable Negatives)](./roadmap/phase-25-the-proof-layer.md)
- <a id="phase-23--inert-to-injection-the-unexfiltratable-agent"></a><a id="phase-23-inert-to-injection-the-unexfiltratable-agent"></a>[Phase 26 — Inert to Injection (The Unexfiltratable Agent)](./roadmap/phase-26-inert-to-injection.md)
- <a id="phase-24--agent-archaeology"></a><a id="phase-24-agent-archaeology"></a>[Phase 27 — Agent Archaeology](./roadmap/phase-27-agent-archaeology.md)
- <a id="phase-28--the-agent-door"></a>[Phase 28 — The Agent Door](./roadmap/phase-28-the-agent-door.md)
- <a id="phase-25--confidential-mesh-compute"></a><a id="phase-25-confidential-mesh-compute"></a>[Phase 29 — Confidential Mesh Compute](./roadmap/phase-29-confidential-mesh-compute.md)
- <a id="phase-26--provable-governance"></a><a id="phase-26-provable-governance"></a>[Phase 30 — Provable Governance](./roadmap/phase-30-provable-governance.md)
- <a id="phase-27--the-agent-society"></a><a id="phase-27-the-agent-society"></a>[Phase 31 — The Agent Society](./roadmap/phase-31-the-agent-society.md)
- [North-Star Capabilities (cross-phase)](./roadmap/north-star-capabilities.md)
- [First-Run & Time-to-Wow (near-term initiative)](./roadmap/first-run.md)
- [Work trackers beyond Jira and Linear](./roadmap/work-trackers.md)
- [Connectors for DevOps, SecOps and FinOps teams](./roadmap/devops-secops-finops-connectors.md)
- [Reach (the owner's track)](./roadmap/reach.md)
- [The Killer Demo (north-star milestone)](./roadmap/killer-demo.md)
- <a id="s--standards-cross-phase"></a>[S — Standards (cross-phase track, reference-impl only)](./roadmap/standards.md)

## Other pages

- <a id="carried-into-s4"></a>[Carried into S4](./roadmap/carried-into-s4.md)
- <a id="client-surfaces"></a>[Client surfaces](./roadmap/client-surfaces.md)
- <a id="rejected-directions"></a>[Rejected Directions](./roadmap/rejected-directions.md)
- [Earlier update notes](./roadmap/earlier-update-notes.md)

## How to Update This Document

- Each phase has its own page in `docs/roadmap/`; this file keeps what concerns them all. A new phase gets a page and its line in the list above.
- When a phase becomes active, update its status in the overview table and add a progress note on its page (e.g. "~14 of 21 items complete").
- Check off individual items (`[x]`) as they land on `main`; update the progress count in the phase status note.
- When a phase completes, add a **Delivered** section (see Phases 1 and 2 for the format) and update the status table.
- Do not add new items to an active phase without a corresponding issue and team discussion.
- **The phase number is the build order** (owner ruling 2026-11-26). There are no spine slots and none is opened. A new phase takes the number of the place where it will be built; done phases keep their numbers and are never renumbered.
- Planned phase items can be reprioritised between phases — open a discussion, then update this file, the phases' pages and `CLAUDE.md` and `GEMINI.md` (AI assistant context files at the repo root that carry architecture and convention summaries for AI-assisted development) to match.
- To change the order, renumber the open phases between, in this file, in the names and headings of their pages and in every document, skill and code comment that cites them (`bun run audit:doc-refs` resolves the anchors); give each renumbered heading a `*(formerly Phase N)*` line and an `<a id>` alias for its old anchor (on the page and on its line in the list above), keep historical text on the number it was written with and add `(now Phase N)` at its first mention of an open phase, and update the [Build order](#build-order) table.
- Update the "Last updated" note at the top whenever significant waves of work land on `main`.
- **When a direction is seriously considered and not taken, record it in [§ Rejected Directions](./roadmap/rejected-directions.md#rejected-directions) with the condition that would reopen it** — not just the verdict. A rejection whose reasoning is missing gets re-proposed; a rejection whose reopening condition is missing gets treated as permanent when it was contingent. Scope the entry narrowly enough that adjacent planned work is not read as rejected too.
