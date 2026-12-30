---
name: nimbus-federation-identity
description: >
  Phase 6 Team federation + identity/access. Federation: the consent-scoped, leak-proof
  federated query gate (invariant `I17` / static `D13`, `federation/query-gate.ts`), shared
  scoped namespaces + per-peer RBAC grants (`namespace-store.ts`), mDNS discovery +
  out-of-band peer pairing (`discovery.ts` / `peer-pairing.ts`), content-free expertise
  routing, the consent broker, and the over-the-wire `LanServer` seam. Identity: OIDC
  device-code SSO + RS256 token verification (invariant `I18` / static `D14`,
  `identity/verifier.ts`), SCIM v2 provisioning on the `I13` HTTP write surface
  (`scim-http-routes.ts`), JWKS cache, and operator↔peer bindings. Covers the
  `federation.*` / `identity.*` / `scim.*` IPC namespaces, the `nimbus team` / `identity` /
  `scim` CLI, the V33 + V34 migrations, and the `[federation]` / `[identity]` / `[scim]`
  nimbus.toml schema. Use when adding or modifying federation or identity/SCIM behavior,
  touching `packages/gateway/src/{federation,identity}/`, wiring a federated query path,
  changing the query gate or token verifier, exposing a Phase 6 method to LAN/Tauri, or
  asking why a federated query returns empty / why identity gates only federation.
---

# Nimbus Phase 6 — Team Federation & Identity/Access

## Why This Skill Exists

Phase 6 (Team) makes Nimbus a collaborative layer **without surrendering local sovereignty**. Two coupled subsystems carry it, each with its own structural invariant:

- **Federation** (Slice 1) — a Gateway can answer a scoped query from a *paired peer* Gateway over the encrypted LAN channel, but **only** through a single leak-proof gate (`I17`).
  - **The LAN wire since Phase 10 FS1 (`I56`, static `D47`):** between two upgraded gateways the channel is a `Noise_IK_25519_AESGCM_SHA256` session (`ipc/lan-noise.ts` the engine, `ipc/lan-session.ts` records + rekey every 1,024 records, `LanServer.handleV2Handshake` the ordered server steps, `sendFederatedOverWire(…, link)` the client with a REQUIRED `LanLink` from `federation/lan-link.ts`). The static identity key (`federation.identity_secret`) only AUTHENTICATES. The old static-box wire is GONE (FS3, 2026-11-24): no `ipc/lan-legacy.ts`, no `sealBoxFrame`/`openBoxFrame`, no `[lan] min_protocol` (a stale `= 1` is ignored with one boot warning), no downgrade check; the server closes a `{` first byte with no reply, counts it and logs the peer's address (`onOldWireRefused`); `lan_peers.proto_version` stays only as the record `nimbus lan status` lists. `LanPeerMatch.protoVersion` is required. Pairing (FS2) is a `Noise_XXpsk0_25519_AESGCM_SHA256` exchange keyed by the pairing code, which is never sent (`ipc/lan-pair-session.ts` drivers, `ipc/lan-pair-server.ts` the responder's ordered steps, `ipc/lan-pair-client.ts` `outboundPairHandshake` with NO v1 fallback; `PairingWindow.currentPsk()` / `consumeOpen()`; a new peer's row starts at `proto_version` 2); a v1 `pair` frame gets no reply. The `isKnownPeer`/`onMessage` seam, `checkLanMethodAllowed` and the I17/I19/I20/I21 gates are unchanged.
- **Identity & Access** (Slice 3) — SSO/OIDC + SCIM **gate federation, and only federation**. Local `ask` / `search` are never affected by identity. Tokens are validated in exactly one place and live only in the Vault (`I18`).

Slice 2 (Team Vault + Quorum HITL) shipped 2026-06-07 ✅ — its surface is frozen. Covers invariants I19/I20/I21 and team-vault/delegation/quorum/purge IPC.

## File Map

**Federation** — `packages/gateway/src/federation/`

| File | Role |
|---|---|
| `query-gate.ts` | **I17** — `answerFederatedQuery`, the ONLY path that answers an inbound `federation.query`. Grant + role + consent + declared-namespace filter; returns the leak-proof `FederatedItem` shape (never `metadata`). |
| `namespace-store.ts` | Shared scoped namespaces + per-peer RBAC grants (`federation_namespaces` / `_filters` / `_grants`, V33). |
| `peer-pairing.ts` / `discovery.ts` / `mdns-discovery-provider.ts` | Mutual-approval pairing (out-of-band code) + mDNS/manual peer discovery. |
| `consent-broker.ts` / `consent-cache.ts` | Owner-consent round-trip for over-the-wire queries (a thin `ConsentBroker` subclass; an unanswered request is a timeout, never remembered as a no); session consent cache. |
| `question-window.ts` | How long this gateway waits for a colleague's gateway, and how long it asks its own person on a colleague's behalf (`questionWindowMs`). |
| `expertise.ts` | Content-free "who knows X?" ranking (ranks only, never item bodies). |
| `federation-server.ts` / `federation-runtime.ts` | `buildFederationLanServer` (started at boot when `[federation].enabled`) + runtime wiring. |
| `federation-audit.ts` | Every federated outcome appended to the BLAKE3 audit chain (`audit_log.federation_json`, V33). |
| `federation-identity.ts` | Bridges identity bindings into federation authorization. |

**Identity** — `packages/gateway/src/identity/`

| File | Role |
|---|---|
| `verifier.ts` | **I18** — the ONLY place IdP tokens are validated (RS256). Federation consults `isOperatorValid()`. |
| `oidc-device-flow.ts` / `oidc-discovery.ts` / `jwks-cache.ts` | OIDC device-code login, discovery doc, cached JWKS. |
| `identity-store.ts` / `identity-vault.ts` | Operator↔peer bindings; raw ID/refresh tokens + SCIM bearer are Vault-only. |
| `scim-service.ts` / `scim-http-routes.ts` | SCIM v2 provisioning; inbound writes arrive on the `I13` `/scim/v2/Users` routes. |
| `deprovision.ts` | Deprovision a user → auto-revoke their federation grants/bindings. |
| `identity-boot.ts` / `identity-runtime.ts` | Boot + runtime wiring. |

## Security Invariants (the triple — wiring + docs + test land together)

- **I17** — federated answering only in `query-gate.ts`; leak-proof shape; static **D13** forbids any federation module other than `query-gate.ts` from importing the item-list query. Answering `peerId` is forced from the Noise-authenticated session, never the request body (I17/R1).
- **I18** — IdP token validation only in `identity/verifier.ts`; raw tokens Vault-only; federation consults `isOperatorValid()`; static **D14** forbids identity-token Vault-key literals outside `identity/`. (D11 is connector-scoped, which is why non-connector identity keys needed a purpose-built D14.)

Both are asserted at runtime in `packages/gateway/src/security-invariants/` (I17/I18 describe blocks) and statically in `scripts/structure-audit/check-nimbus-invariants.ts` (D13/D14). See the `nimbus-security-invariants` skill for the triple-rule contract.

## Surfaces

- **CLI:** `nimbus team` (discover / pair / namespace publish|grant|revoke / query / who-knows / consent / listen) · `nimbus identity` (login / status / logout / list-bindings / bind / unbind) · `nimbus scim` (status / set-token / ...). Full reference: [`docs/cli/team.md`](../../docs/cli/team.md) and [`docs/cli/organization.md`](../../docs/cli/organization.md).
- **IPC:** `federation.*` / `identity.*` / `scim.*` — see the `nimbus-ipc` skill registry. LAN admits `federation.query` / `federation.expertise` (Slice 1), plus answerable Slice 2+ methods: `federation.invoke` / `federation.quorumRespond` / `federation.requestApproval` (team-vault invoke + quorum), `federation.purge` (GDPR), and `federation.auditExport` / `federation.policy` (audit/policy distribution) — all answerable, but not all behind a prompt: `federation.policy` only serves the signed bundle, and `federation.invoke` is gated by a role grant and quorum. Management methods `federation.discover`, `federation.pair`, `federation.peers`, `federation.namespace.*`, `federation.ask*`, `team.auditMerged` + identity/scim methods are not answerable over the LAN. The owner's answers `federation.consentRespond` / `preflightRespond` / `approvalRespond` are refused over the LAN. See `lan-rpc.ts` FORBIDDEN_OVER_LAN for the authoritative blocked list (`I5`). On this computer's own socket `LOCAL_CALLER_BY_METHOD` (`ipc/federation-rpc/callers.ts`) decides: what only a colleague calls is refused to every program (`ERR_FEDERATION_PEER_ONLY`), and what pairs, grants or answers serves `cli` and `ui` connections only (`I63`). A new `federation.*` handler does not compile without its entry there. The Tauri allowlist (`I7`, `ALLOWED_METHODS` in `gateway_bridge.rs`) includes federation/identity/scim/team read/query methods; see `nimbus-tauri-allowlist` for the current count and exact surface. Credential-mutating methods (`federation.pair`, `identity.bind`, `scim.setToken`, `teamvault.put`/`grant`, `hitl.delegate`, `federation.invoke`) remain renderer-forbidden.
- **HTTP:** SCIM provisioning writes (`POST` / `PATCH` / `DELETE /scim/v2/Users`) are 3 of 15 routes on the `WRITE_ROUTE_ALLOWLIST` (`I13`): see `nimbus-http-write-surface` for the authoritative list (currently 15: deployments, SCIM create/patch/delete, admin policy, teams events, the two web-clipper routes, the four research-brief routes, agent invoke, targeted item fetch, and the PDF clip route).
- **Schema:** V33 (federation namespaces/filters/grants + nullable `audit_log.federation_json`, folded into the chain only when present) · V34 (identity/SCIM tables). See `nimbus-db-migrations`.
- **Config:** `[federation]` (transport rides the `[lan]` section), `[identity]`, `[scim]` in `nimbus.toml` — all disabled by default.

## Slice 6a — Asker-side Fan-out (cross-colleague agents)

Phase 6 Slice 6a (2026-06-11) added an **asker-side fan-out layer** on top of the existing `federation.query` / `federation.expertise` primitives — no new invariant, no new answering-side gate (I17 continues to govern all inbound answering unchanged).

**`federation/peer-fanout.ts`** — the shared helper that iterates the paired peers (`LocalIndex.listLanPeers`), dispatches `federation.query` or `federation.expertise` to each peer in parallel (per-peer timeout + error isolation), and merges the results. Built for `ghost`, `conflicts` and `huddle`; `janitor` and `preflight` use it too.

**V38 `federation_known_namespaces`** — asker-side SQLite cache (added by the V38 migration, which set `CURRENT_SCHEMA_VERSION` to 38 at the time — the constant has since moved on; check `index/local-index.ts` for its current value) recording which remote namespaces a successful federated query touched. Lets the agents default to an ambient sweep when `--namespace` is omitted. Rows are pruned when a `no_grant` response is received or a peer is unpaired. This table lives on the **asker** side only — it carries no secret data and is not subject to I17 (which governs the answering side).

**No new invariant for Slice 6a.** The answering side remains fully gated by I17 (`query-gate.ts`). The fan-out adds asker-side orchestration only.

**Schema:** V38 (`federation_known_namespaces`). See `nimbus-db-migrations`.

## Free/busy scheduling (Phase 10, OR-S4-SCHED, `I17` (b), static `D13(b)`)

A paired peer asks `federation.freeBusy { fromMs, toMs }` for the owner's 30-minute free/busy blocks. It is a SECOND answering gate beside `query-gate.ts`, not a query kind: the query gate is namespace-scoped (grant + role + declared filter over item rows), a free/busy answer has no namespace and reads calendar events, so it sits in `federation/free-busy-gate.ts` (`answerFederatedFreeBusy`, the only answerer), served from `federation-server.ts`. The LOCAL owner approves EACH request (`ScheduleConsentBroker`, prompt `federation.scheduleRequest`, answered in `nimbus team listen` through `scheduling.respond`, human answers on `cli`/`ui` only; no standing grant, no delegate); a denial, a timeout and an invalid operator identity are the same `declined`, which is distinguishable from an empty calendar on purpose. The reply is `{ fromMs, blockMs, blocks }` and nothing else; `_lib/free-busy-read.ts` selects only `metadata` and reads five keys. Asking side: `nimbus team schedule <peer> --from --to --duration` (`scheduling.ask`, `federation/schedule-ask.ts`). The approval is a consent broker, so the frozen HITL set does not grow.

## A question to a person at the other end

A program answers at once, a person takes minutes. Four rules make sure that the right person sees the question, and that an answer never comes too late or runs something for nobody:

- **The caller names the limit.** `sendFederatedOverWire` has a 5-second handshake limit and a REQUIRED `answerTimeoutMs` with no default. Take it from `federation/question-window.ts` (`PROGRAM_ANSWER_MS`, `PERSON_ANSWER_MS`, `PREFLIGHT_ANSWER_MS`), and give the CLI command a longer request timeout (`packages/cli/src/lib/rpc-timeouts.ts`).
- **The asker says how long it waits.** Put the same number into the params as `waitMs`. The answering handler ends its question at `questionWindowMs(own window, waitMs, what a yes still needs)`; the value is untrusted and can only shorten.
- **The question ends when the asker is gone.** `LanServer` passes a `gone` signal with each request (`FederationRpcContext.gone`); hand it to the broker (`requestVerdict(input, ms, gone)`) and read it again between the yes and the tool or command. `federation.query` and `federation.auditExport` are the exception: their answer is remembered, so their question stays open and they send no `waitMs`.
- **Every question is shown to the owner, and only the owner answers.** Add a new broker to `TEAM_REQUEST_BROKERS` (`federation/team-requests.ts`): the boot sends the questions of that list with `ownerPromptSend` (to `cli` and `ui` connections, never a broadcast), and `gateway.restartCheck` and the status page count them. Add its question to `nimbus team listen` (`packages/cli/src/commands/team/request-kinds.ts`), and give its answer method an `owner` entry in `LOCAL_CALLER_BY_METHOD`. A colleague's words and tool inputs go into the question only through `federation/shown-text.ts`.

Silence is `no_answer`, never a no: it is answered and audited apart from `denied`, a delegate's silence goes to the owner, and only `outcome: "answered"` makes a delegate's `approved: false` count (I20).

## Gotchas

- **Identity gates federation ONLY.** A common wrong assumption is that enabling `[identity]` affects local `ask`/`search` — it does not. Identity validity is consulted by the federation query gate, nowhere else.
- **The query gate is the chokepoint.** Never add a second code path that returns federated results. Any new federation read must route through `answerFederatedQuery` or it violates I17/D13 (static audit fails before tests run).
- **`FederatedItem` must never carry `metadata`.** The leak-proof shape is the boundary; adding fields there is how a content leak ships.
- **Pre-V33 audit-chain column-resilience:** the `audit_log.federation_json` column is folded into the BLAKE3 hash only when present, so legacy rows hash identically — do not unconditionally include it.
- **`isOperatorValid()` grace window:** validate the units (a past bug applied a ×1000 grace). Tokens are Vault-only; never log or return them.
- **`bun test` ≠ `tsc --noEmit`** for this surface — run the typecheck; the federation/identity wiring has cross-module types that tests don't exercise.
