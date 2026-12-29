<div align="center">

# ☁️ Nimbus

## On-Call Intelligence for DevOps, SecDevOps, and Platform Engineering Teams

*Cross-service incident context in under 100 ms. Consent-gated automation. Your credentials never leave the machine.*

[![CI](https://github.com/nimbus-agent/Nimbus/actions/workflows/ci.yml/badge.svg)](https://github.com/nimbus-agent/Nimbus/actions/workflows/ci.yml)
[![Docs: nimbus-agent.dev](https://img.shields.io/badge/docs-nimbus--agent.dev-blueviolet)](https://nimbus-agent.dev)
[![Built with Bun](https://img.shields.io/badge/runtime-Bun_1.4+-black?logo=bun)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/language-TypeScript_7.x-3178C6?logo=typescript)](https://typescriptlang.org)
[![MCP](https://img.shields.io/badge/protocol-MCP-purple)](https://modelcontextprotocol.io)
![Platforms](https://img.shields.io/badge/platforms-Windows_%7C_macOS_%7C_Linux-blue)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](../LICENSE)
[![Release](https://img.shields.io/github/v/release/nimbus-agent/Nimbus?label=release&color=brightgreen)](https://github.com/nimbus-agent/Nimbus/releases/latest)
[![Discussions](https://img.shields.io/badge/community-GitHub%20Discussions-238636.svg)](https://github.com/nimbus-agent/Nimbus/discussions)

<!-- HERO DEMO PULLED 2026-08-25 — do not re-add without a real capture.
     The cast was rendered from a fake-gateway recording and depicted output the
     product does not produce: a "| Lane | Evidence |" table with a fabricated PR
     #214, ticket AUTH-88 and incident INC-31. That string appears nowhere in
     production source — only in scripts/cast-driver/fixtures/zero-config/events.json.
     The real `nimbus why` emits "# Why" -> "## Authorship" -> "## Gaps", and the
     recorded command sequence (init --no-sync -> connector sync -> why) fails on a
     real machine with "Gateway is not running".
     Restore only from output captured against a REAL gateway. -->

[**Install**](#quick-start) · [**Docs**](https://nimbus-agent.dev) · [**Architecture**](./architecture.md) · [**Roadmap**](./roadmap.md)

</div>

---

## Start here

[Install Nimbus](#1-install), then:

```bash
nimbus demo            # a sample on-call incident, with nothing to set up
```

In a few seconds it shows an alert that just fired, the deploy and pull request before it, why one line of code changed, and who owns it. The people, PRs and incidents are made up and kept apart from your real data. `nimbus demo reset` removes them.

Then use your own repository:

```bash
cd ~/code/your-project
nimbus init                                 # index this repo: no account, no API key
nimbus connector detect --source gh         # connect GitHub with the login the gh CLI already has
nimbus connector sync github
nimbus why src/auth.ts:42                   # who changed this line, in which PR, and why
```

`nimbus why` needs no LLM. To ask questions in your own words with `nimbus ask`, [add a model](#4-ask-a-question). Connect a ticket tracker and an incident tool too, and `nimbus why` also shows the ticket that asked for the change and the incident it touched.

---

Nimbus is an open-source, local-first AI agent built for engineers who run systems in production. A headless **Nimbus Gateway** runs on your machine, maintains a private SQLite index across your entire developer toolchain — source control, CI/CD, cloud infrastructure, monitoring, and incident management — and executes multi-step tasks on your behalf. Every write, send, or delete requires your explicit approval before it runs.

**Your credentials never leave your machine. There is no Nimbus server.**

Every architectural decision in Nimbus is evaluated against one question:

> **Does this return control to the user, or does it erode it?**

The non-negotiables in [Contributing](#contributing) follow from that question — they are load-bearing constraints, not aspirational values.

## Three load-bearing words

- **local** — the SQLite index, the Vault, and the audit log all live on your machine. The cloud is a connector, not the source of truth. Telemetry is opt-in and off by default (`[telemetry] enabled = false`).
- **consent-gated** — every destructive or outbound action is intercepted by a human-in-the-loop gate *before* it runs. It lives in the executor, not the prompt, so it cannot be jailbroken away.
- **MCP** — Nimbus speaks the [Model Context Protocol](https://modelcontextprotocol.io/) in both directions. As a **client** it drives every connector as an MCP server, and any third-party server you register, sandboxed and asking you before each call ([`sandbox.md`](./sandbox.md)). As a **server** it offers your index and its built-in agents to Claude Code, Cursor and other MCP clients through 22 read-only tools: `npx -y @nimbus-dev/mcp` ([editors and coding agents](./cli/coding-agents.md)). The engine never calls a cloud API directly.

---

## What It Does

```bash
# Incident response — answered from the local index, no connector API calls
nimbus ask "The payment-service alert just fired — what changed in the last 2 hours?"

# Line-level provenance — commit authorship from local git, no credentials or LLM needed.
# Connect GitHub, a ticket tracker and an incident tool to extend it with the PR, ticket, and incident.
nimbus why src/auth.ts:42

# Release readiness — cross-service without tab-switching
nimbus ask "Which of my open PRs have failing CI and are blocking the release branch?"

# SecDevOps — correlate security signals with your codebase
nimbus ask "Which repos have critical Snyk vulnerabilities with open PRs touching the affected packages?"

# Data lineage — answered from the local index, no warehouse query
nimbus ask "The Q1 revenue dashboard shows zeroes — which upstream model broke?"

# Blast radius — answered from the relationship graph before you push
nimbus ask "what services depend on src/billing/retry.ts, and which dashboards or pipelines would feel a change to it?"

# Prove what left the machine — the append-only, BLAKE3-chained egress ledger
nimbus prove --since 24h

# Consent-gated automation — every write stops for your approval
nimbus run ./incident-response.yml
```

See [an example session](./examples.md#example-session) and more questions, with a workflow file, in [`examples.md`](./examples.md).

Nimbus is built for engineers and operators who run systems in production: on call, platform, security, data, and the people who lead them ([what each role gets](./audiences.md)). There is no managed cloud service, no Nimbus account, and no relay server.

---

## Quick Start

### 1. Install

**Desktop app (experimental).** Each release also carries the Nimbus desktop app, which bundles
the Gateway and the CLI, runs from the tray and updates itself. It is not yet signed by Apple or
Microsoft, so your OS warns before the first launch: downloads and the steps past the warning are in
[Desktop app (experimental)](https://nimbus-agent.dev/user-guide/install/#desktop-app-experimental).
On Linux the Nimbus apt and dnf repositories carry it as the package `nimbus`.
The headless install below is the supported route.

No admin on macOS and Windows; the Linux `.deb` uses `sudo`.

<details open>
<summary><b>macOS</b></summary>

```bash
# The keychain must be UNLOCKED. Nimbus never shows an authorization dialog (a
# background service could not answer one), so on a locked keychain it fails
# immediately and tells you what to run. Over SSH or in CI, give it its own
# keychain:  security create-keychain -p "" nimbus.keychain
#            security default-keychain -s nimbus.keychain
#            security unlock-keychain  -p "" nimbus.keychain

curl -fsSL https://github.com/nimbus-agent/Nimbus/releases/latest/download/install.sh | sh -s -- --yes
# then open a new shell:
nimbus --version
```

The installer picks Apple silicon or Intel from `uname -m`, verifies the release
signature before it installs anything, and copies the binaries to `~/.local/bin`.

Rather read the script before running it? Download the archive and run the copy
inside it — same installer, no pipe:

```bash
# Apple silicon — for Intel, swap arm64 → x64.
curl -fsSL https://github.com/nimbus-agent/Nimbus/releases/latest/download/nimbus-headless-macos-arm64.tar.gz -o /tmp/nimbus.tar.gz
mkdir -p /tmp/nimbus && tar -xzf /tmp/nimbus.tar.gz -C /tmp/nimbus
less /tmp/nimbus/install.sh
/tmp/nimbus/install.sh
```

</details>

<details>
<summary><b>Linux</b></summary>

```bash
# Credentials live in the OS keystore, and the Gateway will not start without it:
sudo apt install libsecret-tools   # Debian/Ubuntu
# sudo dnf install libsecret       # Fedora/RHEL

curl -fsSL https://github.com/nimbus-agent/Nimbus/releases/latest/download/nimbus_amd64.deb -o /tmp/nimbus.deb
# apt, not `dpkg -i` — the package depends on bubblewrap, and dpkg will
# not install that for you.
sudo apt install /tmp/nimbus.deb
nimbus --version
```

Without `sudo`, or on a server, in a container or in WSL: see [Linux without `sudo`](./install.md#linux-without-sudo)
and [Linux without a desktop](./install.md#linux-without-a-desktop).

</details>

<details>
<summary><b>Windows (PowerShell, no admin)</b></summary>

```powershell
$url = "https://github.com/nimbus-agent/Nimbus/releases/latest/download/install.ps1"
& ([scriptblock]::Create((irm $url))) -Yes
# then open a new PowerShell window:
nimbus --version
```

Works on stock Windows PowerShell 5.1 as well as PowerShell 7. It is spelled
`& ([scriptblock]::Create(...))` rather than `irm ... | iex` because `iex`
cannot pass `-Yes` to the script.

Rather read the script before running it? Download the archive and run the copy
inside it — same installer, no pipe:

```powershell
$url = "https://github.com/nimbus-agent/Nimbus/releases/latest/download/nimbus-headless-windows-x64.zip"
Invoke-WebRequest -Uri $url -OutFile "$env:TEMP\nimbus.zip"
Expand-Archive -Path "$env:TEMP\nimbus.zip" -DestinationPath "$env:TEMP\nimbus" -Force
notepad "$env:TEMP\nimbus\install.ps1"
& "$env:TEMP\nimbus\install.ps1"
```

</details>

**Package managers** (recommended — auto-updating):

| Platform | Command |
| --- | --- |
| macOS / Linux (Homebrew) | `brew install nimbus-agent/tap/nimbus` |
| Windows (Scoop) | `nimbus` bucket — see [`install.md`](./install.md#package-managers-recommended--auto-updating) |
| Windows (winget) | `winget install NimbusAgent.Nimbus` |
| macOS / Linux (Nix, not NixOS) | `nix profile install github:nimbus-agent/Nimbus#nimbus` |
| Debian / Ubuntu (apt) | signed repo — see [`install.md`](./install.md#linux-repositories-apt--yum) |
| Fedora / RHEL (dnf) | signed repo — see [`install.md`](./install.md#linux-repositories-apt--yum) |

Native installers (`.msi`, `.pkg`, `.rpm`), the apt and dnf repositories, the AppImage, the desktop app's packages, plain archives and how each of them updates: **[`install.md`](./install.md)**.

**Verifying what you downloaded.** Every release artefact is covered by a GPG-signed SHA-256 manifest (`SHA256SUMS.asc`, key `5A20457CCD8B53FFAA945240886ADA6B487CAB6E`) — that manifest is the cross-platform integrity proof. Linux artefacts and the AppImage additionally ship an individual `.asc` sidecar; the macOS and Windows archives do not, so verify those against the manifest. The gateway and CLI binaries also carry GitHub build-provenance attestations. When it downloads a release, the installer runs the manifest check for you: it verifies `SHA256SUMS.asc` against a fingerprint pinned inside the script itself, refuses to install on a mismatched, expired or revoked key, then checks the downloaded archive against the manifest. If `gpg` is missing, or the signature file cannot be fetched, it installs on the checksum alone and says so — `SIGNATURE NOT CHECKED` — rather than letting a checksum pass read as a signature pass. To verify by hand, see [`verify-release-integrity.md`](./verify-release-integrity.md); the fingerprint is also published in [`release/signing-keys.md`](./release/signing-keys.md), and the key itself is [`release/SIGNING-KEY.asc`](./release/SIGNING-KEY.asc).

### 2. See it work, then index your repo

```bash
nimbus demo                # sample data, needs no account, key or keyring
cd ~/code/your-project
nimbus init
```

`nimbus init` adds the repo to `nimbus.toml` with code indexing on, starts the gateway, and indexes it. It appends to your config and never rewrites it, so your comments and existing settings survive (and it keeps a `nimbus.toml.bak`). When the index found one, it prints a real `file:line` from your own repo to try first, and in a terminal offers to run `nimbus wow`, a short tour of what it indexed:

```bash
nimbus why src/auth.ts:42
```

Authorship comes from your local git history, with no credentials and no LLM.

### 3. Connect GitHub

`nimbus init` offers to reuse the login of the `gh` CLI, if you have it. You can also do that later, or [create a token](https://github.com/settings/personal-access-tokens):

```bash
nimbus connector detect --source gh                  # or:
nimbus connector auth github --token <your_PAT>

nimbus connector sync github
nimbus why src/auth.ts:42                            # now with the pull request, once the sync has it
```

A token in a command stays in your shell history; `NIMBUS_GITHUB_PAT` in the environment works too. Jira, Linear, PagerDuty and ~90 others connect the same way. Google, Slack and other browser sign-ins first need an OAuth client of your own; `nimbus connector auth <service>` says how to create it. See [Connect your first service](https://nimbus-agent.dev/user-guide/connect-your-first-service/).

### 4. Ask a question

`nimbus ask` is the one step here that needs an LLM. Keep it on your machine with [Ollama](https://ollama.com):

```bash
ollama pull llama3.1
nimbus config set llm.local_model llama3.1
nimbus stop && nimbus start
nimbus ask "what changed in this repo this week?"
```

Use a model of 7B parameters or more: Nimbus does not answer questions with a smaller one unless you lower `[llm] min_reasoning_params`. For a hosted model instead, see [Add a model](https://nimbus-agent.dev/user-guide/first-run-setup/#add-a-model). With a model, the briefs also read as prose (`[agents] synthesis`, default `"local"`).

### 5. From day to day

```bash
nimbus status                             # is it running, and are the connectors healthy?
nimbus doctor                             # what is wrong, and how to fix it
nimbus connector list                     # every connector and its last sync
nimbus search "quarterly review" --service google_drive
nimbus why src/auth.ts:42                 # line provenance across six lanes
nimbus expert payment-service             # who has the most context
nimbus impact src/billing/retry.ts        # reverse-dependency blast radius
nimbus catchup --since 7d                 # personalized retrospective digest
nimbus metrics dora --service payment-service
nimbus prove --since 24h                  # what left the machine
```

All of them by task, with sandboxed code, computer use, media and scripts: [`everyday-use.md`](./everyday-use.md). Every subcommand, flag and exit code, and the whole `nimbus.toml`: [`cli-reference.md`](./cli-reference.md). Where the settings and data live: [`cli/configuration.md`](./cli/configuration.md#the-first-run-and-where-the-files-are).

---

## How It Works

```text
~90 cloud services ─▶ first-party MCP connectors ─▶ local SQLite index (+ embeddings)
                                                          │
                              your question ─▶ engine ─▶ HITL consent gate ─▶ action
                                                          │
                CLI · desktop app (experimental) · VS Code · web clipper · Slack/Teams bot
```

A headless **Bun Gateway** maintains the private index and runs the agent; clients talk to it only over local JSON-RPC IPC. Credentials live in the OS keystore (DPAPI / Keychain / libsecret; on Linux you can choose one encrypted file instead, invariant I71) — never in logs or config, and over IPC only on a local connection that has proven it can read the gateway's key file (invariant I62). Full design: [`architecture.md`](./architecture.md).

Windows 10+, macOS 13+ and Linux are equally supported ([which versions](./cross-platform.md)). A search over 50,000 indexed items takes under 100 ms ([measurements](./performance.md)). The tech stack and the folders of this repository: [`architecture/directory-structure.md`](./architecture/directory-structure.md).

---

## Connectors

Every tool your on-call rotation depends on, unified in one local index. Cross-service queries are answered without an API call — the data is already there.

**90+ first-party MCP connectors** across Google, Microsoft, GitHub/GitLab/Bitbucket, Slack, Jira, Linear, Notion and Confluence, plus observability, CI/CD, security & quality, feature flags, GitOps, data & BI, deploy, finance, and support tools. The authoritative roster is `CONNECTOR_VAULT_SECRET_KEYS` in `packages/gateway/src/connectors/connector-secrets-manifest.ts`; the browsable version is in the [connector docs](https://nimbus-agent.dev/connectors/).

Which came with which phase: [`connectors/README.md`](./connectors/README.md). To add your own service, write [a connector or an extension](./cli/extension-authoring.md#connector-or-extension).

---

## Security

- **No plaintext credentials** — OAuth tokens live in the OS keystore, or, on Linux if you choose it, in one encrypted file. They are never written in plaintext and never logged.
- **Structural HITL gate** — every delete, send, and move is blocked at the executor by a compile-time constant set. The agent cannot reason around a function that doesn't exist.
- **Connector isolation** — connectors run as sandboxed child processes (bwrap + seccomp on Linux, `sandbox-exec` on macOS, AppContainer on Windows). They receive only their declared service's credentials, and cannot enumerate Vault keys or access other connectors. An installed extension runs only after you approve it, sandboxed the same way ([Extensions](./cli/extensions.md)).
- **Prompt injection** is mitigated by injecting file content and API responses as typed `<tool_output>` data blocks, never as instructions.
- **Full audit log** — every action, including every HITL decision, is recorded in a local BLAKE3-chained SQLite table before the action executes; `nimbus audit verify` proves the chain.
- **Egress ledger** — every authorized outbound action is appended to an append-only, BLAKE3-chained ledger before dispatch, and a failed append aborts the action. `nimbus prove` reports what left the machine.
- **Enumerated invariants** — each with a production wiring site, a page listed in [`SECURITY-INVARIANTS.md`](./SECURITY-INVARIANTS.md), and an enforcement test. A static audit runs before the test suite; the runtime tests stay authoritative.
- **Internal security audit (B1, 2026-04-25)** — 8 trust surfaces reviewed, 78 findings, none critical; all High and Medium items were closed before `v0.1.0`. [The full record](./SECURITY.md#security-audits).

**What the agent door does not guard.** The agent door guards writes that pass through Nimbus. An agent that holds its own credentials, or can run commands, can act without it. The ledger records the actions Nimbus dispatches, not network traffic. The proposer's name is not verified. An agent that can run commands in your terminal can still approve its own proposals. The label an agent's proposals carry is either the name the agent declares or the `--agent <name>` value in its server entry (`nimbus mcp-server --stdio --agent <name>`); the approval prompt says which, and marks both UNVERIFIED.

> **Note:** Nimbus's guarantees hold at the process boundary. It is not a firewall, antivirus, or VPN application; endpoint protection (AV/EDR), network security (VPN/Firewall), and OS-level hardening are your responsibility. See [SECURITY.md](./SECURITY.md) for the full boundary definition.

Found a vulnerability? [`SECURITY.md`](./SECURITY.md#reporting-a-vulnerability) holds the disclosure policy, and the security model below it.

---

## Where the Project Is

Nimbus uses phases, not calendar dates. A phase completes when its acceptance criteria pass, or when an owner ruling records a criterion as superseded or a stated bound (the roadmap row says which). **Phases 1–6 are ✅ complete, and so are Phase 8 (2026-12-02), Phase 8.5 (2026-12-06) and Phase 9 (2026-12-13); Phase 7 is open, Phase 11 is deferred until users ask, and Phase 12 is being built.** Since 2026-11-26 the phase number is the build order (the earlier spine slots S1 to S4 are shipped records, and slot S5 was removed); the planned rows below are in the order they are built. The planned phases were reordered and renumbered on 2026-11-30: Desktop Distribution moved up to 9 and Compliance Receipts to 11, and Phase 8 was trimmed to what one engineer uses ([`roadmap.md` § Build order](./roadmap.md#build-order)).

| Phase | Theme | Status |
|---|---|---|
| 1 | Foundation | ✅ Complete |
| 2 | The Bridge (15 connectors) | ✅ Complete |
| 3 | Intelligence (semantic search, CI/CD, cloud) | ✅ Complete |
| 3.5 | Observability & Developer Experience | ✅ Complete |
| 4 | Presence (local LLM, multi-agent, VS Code extension, TUI; voice code written but never wired) | ✅ Complete |
| 5 | The Extended Surface | ✅ Complete |
| 6 | Team (federation, Team Vault, SSO/SCIM, ChatOps, Share) | ✅ Complete |
| S1 | Local Brain — egress ledger, implicit knowledge, the built-in agent set | ✅ Complete |
| S2 | Local Compute Fleet — sandboxed code execution, local computer-use, agent fleets | ✅ Complete (2026-10-10) |
| S3 | Open Surface — the MCP capture sink, the extension runtime, role packs, the extension registry | ✅ Complete (2026-11-04) |
| S4 | Autonomous Agent — connector write-enablement (Phase 9.7), standing approvals, scheduled workflows, the morning briefing and the incident engine (Phase 10), the On-Call Copilot (Phase 17) and the agent door (Phase 28) | ✅ Complete (2026-11-26) |
| 7 | The Cost Pack — spend joined to the deploy, the pull request and the owner | In progress (every cost slice shipped; the owner's launch of the agent-door copy and GCP's FOCUS export, still in preview, are open) |
| 8 | Engineering Excellence — service catalog and ownership, feature flags, the excellence brief, two HTTP routes for the browser extension | ✅ Complete (2026-12-02) |
| 8.5 | Contextual Surfaces — item lookup and fetch over IPC, the reviews you receive, an `editor` connection kind, smaller reads for the editor | ✅ Complete (2026-12-06) |
| 9 | Desktop Distribution (the Tauri desktop app in each `vX.Y.Z` release, bundling the gateway and CLI; self-update, rollback and package-manager distribution) | ✅ Complete (2026-12-13) — the desktop app ships in each release since v12.5.0, unsigned and labelled experimental, with self-update, rollback, the apt/dnf repositories, Homebrew cask and winget package (a Nix flake covers the headless build); OS code signing is a separate owner item |
| 11 | Compliance Receipts — the evidence bundle that gets Nimbus approved at work | Deferred until users ask (owner ruling 2026-12-13) |
| 12 | Security Engineering | In progress. The application-security project (`nimbus security`, `nimbus deps`) is complete, and so are just-in-time AWS credentials, `nimbus panic`, the customer-data guard and honeytokens; `nimbus posture`, `nimbus incident security`, `nimbus supply-chain` and `nimbus access` shipped by 2026-12-23. Further security connectors and least-privilege for Okta are open |
| 13 | AI Engineering Loop | Planned |
| 14 | Agent Evolution / AI v2 (the open rows) | Planned |
| 15 | Vertical Personas | Planned |
| 16 | Sovereign Mesh | Planned |
| 18 | Mobile Companion | Planned |
| 19 | The Platform Layer, with the team server — an always-on Nimbus a team runs on its own server | Planned |
| 20, 21 | Enterprise; Cross-Organizational Federation | Planned |
| 22, 23 | Ambient Surfaces; Personal & Household Federation | Planned |
| 24, 25, 26, 27, 29, 30, 31 | The research phases (trust substrate, proof layer, inert to injection, agent archaeology, confidential mesh compute, provable governance, the agent society) | Planned |

What each finished part does is in [`shipped.md`](./shipped.md). The dated delivery log is [`CHANGELOG.md`](./CHANGELOG.md) — it is the single source for what landed when. [`roadmap.md`](./roadmap.md) carries the acceptance criteria, sequencing, and per-phase summaries.

---

## Ecosystem

Nimbus is a gateway plus a set of surfaces that talk to it. All of these are separate, independently released repositories:

| Repo | What it is |
|---|---|
| [nimbus-sdk](https://github.com/nimbus-agent/nimbus-sdk) | The extension-authoring contract (npm, MIT) — what a connector is written against |
| [nimbus-client](https://github.com/nimbus-agent/nimbus-client) | Typed IPC wrapper (npm, MIT) — how a client talks to the gateway; consumed by `packages/cli` and the VS Code extension |
| [nimbus-mcp](https://github.com/nimbus-agent/nimbus-mcp) | `@nimbus-dev/mcp` (npm, MIT) — the launcher that exposes your local index and agents to any MCP client; listed in the official MCP Registry as `io.github.nimbus-agent/nimbus` |
| [create-nimbus-connector](https://github.com/nimbus-agent/create-nimbus-connector) | Scaffolding generator for a new connector |
| [nimbus-vscode](https://github.com/nimbus-agent/nimbus-vscode) | VS Code / Open VSX extension |
| [nimbus-web-clipper](https://github.com/nimbus-agent/nimbus-web-clipper) | **Nimbus Companion** — the Chrome + Firefox MV3 browser extension (formerly "Nimbus Web Clipper"; the repo slug is unchanged); the gateway-side surface stays in this repo |

Three repositories that held only a vision and a build prompt (`nimbus-raycast`, `nimbus-statuspage` and `nimbus-postmortem`) were retired on 2026-11-12 without being built; [`roadmap.md` § Client surfaces](./roadmap/client-surfaces.md#client-surfaces) says where each one's work went. Four more were archived on 2026-12-03: `nimbus-security` (its policy is now [`SECURITY.md`](./SECURITY.md)), `awesome-nimbus` (a list with no community entries), `nimbus-benchmarks` (never published anything; the perf history lives in this repo) and `nimbus-connector-registry` (the registry shipped inside the gateway).

The SDK and client are **MIT**, not AGPL — building on Nimbus does not pull the core's license into your project.

---

## Contributing

Architecture is stabilizing; not all interfaces are frozen.

1. Read [`architecture.md`](./architecture.md) — understand the subsystems and their contracts.
2. Review the **non-negotiables** below — they are not aspirational values; PRs that violate them will not be merged.
3. Check issues tagged `good first issue`.
4. Open a discussion before large PRs.

**Adding a connector is the easiest way in.** First-party connectors live in [nimbus-agent/nimbus-mcp-servers](https://github.com/nimbus-agent/nimbus-mcp-servers); write one by following its [guide to adding a connector](https://github.com/nimbus-agent/nimbus-mcp-servers/blob/main/docs/adding-a-connector.md). [`create-nimbus-connector`](https://github.com/nimbus-agent/create-nimbus-connector) 0.14.0 and later generates one there from a JSON spec: run it inside a nimbus-mcp-servers checkout, and apply the edits it prints. See [Contributing](./CONTRIBUTING.md#adding-a-new-mcp-connector).

For workflow, verification commands, and PR expectations, see [`CONTRIBUTING.md`](./CONTRIBUTING.md). Community standards are in [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md).

**Non-negotiables** — PRs violating these will not be merged:

- Local-first: no credentials or user data leaving the machine without explicit user action
- HITL is structural: consent gate in the executor, not the prompt
- No plaintext credentials: Vault only
- Platform equality: all three platforms, always
- MCP as connector standard: Engine never calls cloud APIs directly
- No `any`: use `unknown` for external data; TypeScript strict mode
- License integrity: contributions to core packages must be AGPL-3.0 compatible

**Community:**

- 💬 [GitHub Discussions](https://github.com/nimbus-agent/Nimbus/discussions) — questions, ideas, show-and-tell.

To build Nimbus yourself, see [`build-from-source.md`](./build-from-source.md); how it is tested is in [`testing.md`](./testing.md).

---

## Pricing

Nimbus is open source, all of it. There are no feature tiers: the gateway and the CLI are AGPL-3.0, and everything they do, including the team features (shared index namespaces, Team Vault, multi-user HITL, LAN federation, SSO/SCIM), is in the open core. What the roadmap plans for teams and institutions (a team server, audit log shipping, Helm/Docker) will be open too.

The project accepts sponsorship, and the maintainers may offer paid support and an SLA as a service. Neither buys a feature.

The Extension SDK (`@nimbus-dev/sdk`) is MIT-licensed — extension authors have no copyleft obligation.

Commercial license for embedding Nimbus in a product without AGPL obligations: contact the maintainers.

---

## License

Dual-licensed by design.

**Core (Gateway, CLI, MCP connectors):** AGPL-3.0 — see [LICENSE](../LICENSE). Anyone running Nimbus as a network service must publish their modifications under the same terms. This is intentional: the AGPL protects users by preventing vendors from stripping the privacy guarantees and offering a hosted "Nimbus Cloud."

**Extension SDK (`@nimbus-dev/sdk`) and client library (`@nimbus-dev/client`):** MIT — so extensions and integrations stay unencumbered.

---

<div align="center">

**[Architecture](./architecture.md) · [Roadmap](./roadmap.md) · [CLI Reference](./cli-reference.md) · [Changelog](./CHANGELOG.md) · [Security](./SECURITY.md) · [Releases](https://github.com/nimbus-agent/Nimbus/releases)**

</div>
