# Directory structure and tech stack

Part of [Nimbus Architecture](../architecture.md).

## Tech stack

| Layer | Technology |
|---|---|
| **Runtime** | [Bun v1.4+](https://bun.sh) — native TypeScript, fast startup, built-in SQLite |
| **Language** | TypeScript 7.x strict mode |
| **Agent Framework** | [Mastra](https://mastra.ai) — structured agents, tool registration, workflow orchestration |
| **Integration Protocol** | [Model Context Protocol](https://modelcontextprotocol.io) — all connectors speak MCP; Engine never calls cloud APIs directly |
| **Local Database** | `bun:sqlite` + [sqlite-vec](https://github.com/asg017/sqlite-vec) — metadata index + vector search |
| **Secrets — Windows** | Windows DPAPI |
| **Secrets — macOS** | Keychain Services |
| **Secrets — Linux** | Secret Service API via `libsecret` |
| **IPC** | JSON-RPC 2.0 over Domain Socket / Named Pipe — local-only, no TCP surface |
| **CLI** | Bun + [@clack/prompts](https://github.com/natemoo-re/clack) |
| **Desktop UI** | [Tauri 2.0](https://tauri.app) + React 19 (~5MB native shell) |
| **LLM** | Local Ollama / llama.cpp, or Anthropic, OpenAI, Gemini or xAI (each opt-in) |
| **Embeddings** | `@xenova/transformers` (local, no API key) / OpenAI (opt-in) |
| **Extension SDK** | `@nimbus-dev/sdk` (MIT-licensed npm package) |
| **Client Library** | `@nimbus-dev/client` (MIT-licensed npm package) — typed IPC wrapper; `MockClient` for scripts and extensions |
| **Testing — Gateway/CLI** | `bun test` |
| **Testing — UI** | Vitest + `@testing-library/react` |
| **Testing — E2E Desktop** | `bun test` on a built app: sidecars present, packaged CLI and gateway run |
| **CI** | GitHub Actions — PRs gate on Ubuntu, macOS and Windows; pushes run the full 3-platform matrix |
| **Release** | `bun build --compile` binaries; GPG-signed checksums, no OS code signature yet |

## Directory structure

```text
nimbus/
├── packages/
│   ├── gateway/
│   │   └── src/
│   │       ├── platform/       ← PAL: win32.ts, darwin.ts, linux.ts
│   │       ├── engine/         ← Mastra agent, router, planner, HITL gate,
│   │       │                      coordinator (parallel sub-agent dispatch), sub-agent
│   │       ├── agents/         ← Built-in read-only agents: expert/impact/catchup (Phase 5 T3),
│   │       │                      ghost/conflicts/huddle (Phase 6 Slice 6a), janitor/preflight
│   │       │                      (Slice 6b); _lib/ for shared findings/render/synthesize/gap-notes
│   │       ├── vault/          ← DPAPI, Keychain, libsecret implementations
│   │       ├── db/             ← verify, repair, snapshot, index-health, metrics, latency-ring-buffer, write
│   │       ├── index/          ← SQLite schema + migrations, item store, body/depth
│   │       ├── connectors/     ← Connector registry, lazy mesh, health model (health.ts)
│   │       ├── sync/           ← Delta sync scheduler, connectivity probe (connectivity.ts)
│   │       ├── config/         ← Config loader, schema versioning, profiles, env-var overrides
│   │       ├── telemetry/      ← Opt-in aggregate telemetry collector (no content, configurable endpoint)
│   │       ├── extensions/     ← Extension Registry, manifest validator, child process manager
│   │       ├── llm/            ← Ollama + llama.cpp providers (Phase 4) + the four cloud
│   │       │                      adapters (S2 slice 2b: Anthropic/OpenAI/Gemini/xAI), router,
│   │       │                      registry, GPU arbiter
│   │       ├── voice/          ← STT/TTS/wake-word code; only STT is used (by `multimodal/`)
│   │       ├── updater/        ← Auto-update state machine, manifest fetcher, Ed25519 verifier (Phase 4)
│   │       ├── automation/     ← Watcher engine, graph-predicate evaluator
│   │       ├── federation/      ← Consent-scoped federated query gate (I17), namespaces/RBAC,
│   │       │                      discovery/pairing, invoke + preflight gates (Phase 6)
│   │       ├── identity/        ← OIDC device-code SSO, RS256 verifier (I18), SCIM (Phase 6)
│   │       ├── teamvault/       ← Team-scoped credentials + access control (I19) (Phase 6)
│   │       ├── policy/          ← Signed org-policy lifecycle, PolicyGate (I22) (Phase 6)
│   │       ├── chatops/         ← Bidirectional Slack/Teams @nimbus bot (I23) (Phase 6)
│   │       ├── tribal/          ← Repeat-question detection + owner-HITL KB capture (I25) (Phase 6)
│   │       ├── share/           ← Outbound share gate (I27), keypair, redaction, recipes (Phase 6)
│   │       ├── clips/           ← Web-clipper surface + pairing window (I30) (Phase 6 Slice 9)
│   │       ├── egress/          ← Append-only BLAKE3 egress ledger (I29) + the per-class
│   │       │                      appenders it is built from (S1)
│   │       ├── briefs/          ← Owner-triggered multi-source research pass (S1, default-off)
│   │       ├── glossary/        ← Implicit-knowledge terminology extraction (S1)
│   │       ├── decisions/       ← Implicit ADR extraction (S1)
│   │       ├── ownership/       ← Ownership graph (S1)
│   │       ├── premortem/       ← Comparable-history risk themes (S1)
│   │       ├── metrics/         ← DORA calculators + bucketed time series (`nimbus stats`)
│   │       ├── exec/            ← Sandboxed code-execution gate (I33) (S2)
│   │       ├── computer-use/    ← HITL-gated browser + terminal lanes (I35), cu-lanes/ drivers (S2)
│   │       ├── toolgen/         ← Runtime tool generation: create gate (I39), brokered egress,
│   │       │                      signed saved-tool persistence (I40) (S2)
│   │       ├── fleet/           ← Overnight sub-agent fleets: scheduler, invoker, store,
│   │       │                      the I38 synthesis decorator, change digest (S2)
│   │       ├── multimodal/      ← Media understanding (S2): media-gate.ts (the chokepoint every
│   │       │                      understander goes through, and the local-vs-remote decision,
│   │       │                      I37), multimodal-config.ts (the [multimodal] section), vlm/
│   │       │                      (VlmProvider seam + the Ollama adapter, PR 2; vlm/remote/ is
│   │       │                      the one non-local factory, PR 4), frames/ (frame extraction +
│   │       │                      the audio/video composite understander, PR 2), stt/
│   │       │                      (whisper-cli + ffmpeg, PR 1), cloud-bytes.ts + cloud-url-
│   │       │                      resolver.ts (budgeted, I29-ledgered cloud byte-fetch, PR 3),
│   │       │                      media-grant-store.ts (the V59 media_grant table's sole
│   │       │                      writer — D27(b), PR 4)
│   │       └── ipc/            ← JSON-RPC 2.0 server, consent channel,
│   │                              http-server.ts (HTTP API: read-only reads + the I13 writes),
│   │                              metrics-server.ts (Prometheus endpoint, localhost only),
│   │                              lan-server.ts (Noise-encrypted LAN RPC),
│   │                              agents-rpc.ts (the agents.* handlers)
│   │
│   ├── cli/
│   │   └── src/
│   │       ├── commands/       ← the CLI command modules; the command names are
│   │       │                      `COMMAND_NAMES` in registry.ts
│   │       ├── tui/            ← Ink-based rich TUI (Phase 4 WS6)
│   │       └── ipc-client/     ← types only: IPCClient/MockClient/NimbusClient from
│   │                               the published @nimbus-dev/client package
│   │                               (connections are made in lib/ipc-proof/)
│   │
│   │   (@nimbus-dev/client — NimbusClient public API, ipc-transport.ts,
│   │    mock-client.ts — was extracted to its own
│   │    repo, nimbus-agent/nimbus-client (npm, MIT), mirroring the
│   │    @nimbus-dev/sdk extraction. packages/cli and the VS Code extension
│   │    consume it as a published npm dependency; it releases independently
│   │    of the Gateway.)
│   │
│   ├── docs/                   ← Astro Starlight documentation site (Phase 3.5)
│   │   └── src/content/docs/  ← getting-started, user-guide, connectors, client-library, faq, …
│   │
│   ├── ui/                     ← Tauri 2.0 desktop app (Phase 4)
│   │   ├── src-tauri/          ← Rust shell
│   │   └── src/
│   │       ├── components/     ← one folder per area (chrome/, dashboard/, hitl/, …) +
│   │       │                      GatewayOfflineBanner, HotkeyFailedBanner,
│   │       │                      PendingUpdates
│   │       ├── ipc/            ← Gateway IPC client for WebView
│   │       └── pages/          ← one file per page (Dashboard, Approvals, Incidents,
│   │                              Marketplace, Settings, …)
│   │
│   │   (the VS Code / Open VSX extension was extracted to its own repo,
│   │    nimbus-agent/nimbus-vscode — it consumes the published
│   │    @nimbus-dev/client; the browser web clipper likewise lives in its own
│   │    repo, nimbus-agent/nimbus-web-clipper, talking to the gateway web-clip
│   │    HTTP surface. Both release independently of the Gateway.)
│   │
│   │   (the first-party MCP connectors live in their own repo,
│   │    nimbus-agent/nimbus-mcp-servers, published as @nimbus-dev/connectors)
│   │
│   │   (@nimbus-dev/sdk — NimbusExtensionServer, NimbusItem/NimbusVault types,
│   │    MockGateway testing helpers — was extracted to its own repo,
│   │    nimbus-agent/nimbus-sdk (npm, MIT). The connectors consume it as a
│   │    published npm dependency; it releases independently of the Gateway.)
│   │
│   ├── registry-format/        ← extension-registry rules shared by gateway, CLI and registry CI
│   ├── admin-console/          ← dependency-free static admin console (served at /admin/*)
│   └── github-actions/         ← first-party GitHub Actions (annotate-action, preflight-query,
│                                  registry-action);
│                                  tracked, intentionally NOT workspace members
│
├── .github/
│   ├── workflows/
│   │   ├── ci.yml              ← PR (ts + rust + cross-platform + duplication + structure)
│   │   │                          + push (3-OS matrix) + the E2E Desktop build check
│   │   ├── _test-suite.yml     ← reusable: unit + coverage gates + integration + e2e + UI
│   │   ├── _perf.yml           ← reusable: B2 perf benches (matrix runners)
│   │   ├── _perf-reference.yml ← reusable: reference-machine perf bench
│   │   ├── _structure.yml      ← reusable: boundaries + any-count + Nimbus invariants + document checks
│   │   ├── security.yml        ← bun audit + trivy (PRs + nightly)
│   │   ├── codeql.yml          ← CodeQL JavaScript/TypeScript + Rust
│   │   ├── scorecard.yml       ← OpenSSF Scorecard (weekly + on default-branch push)
│   │   ├── release.yml         ← bun build --compile → signed binaries → GitHub Releases
│   │   ├── release-please.yml  ← Conventional-commit changelog + tag automation
│   │   ├── labeler.yml
│   │   ├── lock-threads.yml
│   │   └── stale.yml
│   └── BRANCH_PROTECTION.md   ← required check configuration (manual GitHub settings)
│
├── docs/
│   ├── README.md              ← the repository landing page (GitHub renders this as the repo home)
│   ├── architecture.md         ← index of the pages in architecture/
│   ├── SECURITY.md
│   ├── roadmap.md
│   ├── CONTRIBUTING.md
│   ├── CODE_OF_CONDUCT.md
│   ├── CHANGELOG.md            ← dated delivery log (canonical)
│   ├── cli/                    ← the pages of cli-reference.md, one per group of commands
│   ├── release/                ← release runbooks + manual smoke checklist
│   ├── templates/              ← copy-paste CI (e.g. extension authors)
│   └── contributors/           ← author walkthroughs
│
├── bunfig.toml
└── package.json                ← Bun workspace root
```

---

*Nimbus Architecture v1.0 — Built for engineers who run systems in production. Cross-platform. Security-hardened. DevOps and SecDevOps ready. Extension-ready.*
