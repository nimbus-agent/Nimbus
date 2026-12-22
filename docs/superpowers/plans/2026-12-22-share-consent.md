# Share consent and proposals without storing — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `nimbus share create` and `nimbus share forward` prompt their own terminal and succeed. Share requests reach and are answered only by the connections the owner's ruling names. `incident.proposals { store: false }` writes nothing.

**Architecture:** The shared `ConsentBroker` gains origin-aware methods beside its unchanged ones. The share RPCs gain the caller's `{ clientId, kind }` and per-kind tables. The CLI answers its own broadcast, as `nimbus exec` does. The remediation service gains a read-only `preview`.

**Tech Stack:** Bun, TypeScript strict, `bun:test`, `@clack/prompts`.

**Spec:** `docs/superpowers/specs/2026-12-22-share-consent-design.md`

## Global Constraints

- Every kind table is `Readonly<Record<ClientKind, …>>`, total over `ClientKind`, in `packages/gateway/src/ipc/_lib/owner-kinds.ts`.
- Refusals: `-32000`, message `ERR_SHARE_FORBIDDEN_CLIENT: …`. Bad params: `-32602`, `ERR_INVALID_PARAMS: …`.
- `ConsentBroker.request`, `requestVerdict` and `respond` keep their signatures. Other brokers are not edited.
- Files over 500 lines never grow (`bun run audit:file-size`); split before adding.
- No person data or third-party text in logs. No raw SQL outside the existing store modules.
- Each change gets an entry under `## Post-Phase-6 deliveries` in `docs/CHANGELOG.md`, and `docs/architecture.md` I27/I63 text is updated.
- `bun run preflight:fast` must pass before each push.

## Review Focus

1. An editor answering a request with no origin (a forward): must be `{ matched: false }`, request still pending.
2. A connection that never declared its kind (`unknown`) calling `share.create`: refused, nothing collected.
3. Windows `sink.path` values `\out.json`, `C:out.json`, `""`: all refused; `C:\x\out.json` and `\\host\share\x.json` accepted.
4. `incident.proposals` from an `editor` without `store`: no row inserted or updated.
5. A CLI prompt left open when the Gateway disconnects the request: the handler must not hang the command after `share.create` resolves.

---

### Task 1: Broker origin, `respondIf`, `denyFrom`

**Files:** Modify `packages/gateway/src/util/consent-broker.ts`. Test `packages/gateway/src/util/consent-broker.origin.test.ts`.

**Interfaces — Produces:**

- `export interface ConsentOrigin { readonly clientId: string; readonly kind: ClientKind }`
- `ConsentBroadcast` stays `(method, params) => void`. A new optional `setTargetedSend(fn: (method: string, params: unknown, origin: ConsentOrigin | undefined) => void)`; when set, `requestVerdictFrom` uses it instead of the broadcast.
- `requestVerdictFrom(input: TInput, ttlMs: number, origin: ConsentOrigin | undefined): Promise<ApprovalVerdict>`
- `requestFrom(input, ttlMs, origin): Promise<boolean>` (`=== "approved"`)
- `respondIf(requestId: string, approved: boolean, mayAnswer: (origin: ConsentOrigin | undefined) => boolean): boolean`
- `denyFrom(clientId: string): number` (how many were denied)

- [ ] Tests first: `respondIf` with a false predicate returns false and a later `respond` still settles it; with a true predicate it settles; `denyFrom` settles only that client's requests as `"denied"` and clears their timers; `requestVerdictFrom` calls the targeted send with the origin and not the broadcast; `request` still broadcasts.
- [ ] Run `bun test packages/gateway/src/util/consent-broker.origin.test.ts`. Expected: FAIL (methods missing).
- [ ] Implement. Store `origin` on `Pending`.
- [ ] Run the new test plus `bun test packages/gateway/src/util`. Expected: PASS.
- [ ] Commit `feat(gateway): consent requests remember which connection raised them`.

### Task 2: Kind tables and the share dispatch caller

**Files:** Modify `packages/gateway/src/ipc/_lib/owner-kinds.ts`, `packages/gateway/src/ipc/share-rpc.ts`, `packages/gateway/src/ipc/server/dispatchers/share-rpcs.ts` (and its caller passing `clientId`). Test `packages/gateway/src/ipc/share-rpc.kinds.test.ts`.

**Interfaces — Produces:**

- `SHARE_CREATE_BY_KIND: Readonly<Record<ClientKind, boolean>>`
- `SHARE_ANSWER_BY_KIND: Readonly<Record<ClientKind, "any" | "own" | "none">>`
- `export interface ShareCaller { readonly clientId: string; readonly kind: ClientKind }`
- `dispatchShareRpc(method, params, ctx, caller: ShareCaller)`
- `ShareRpcCtx.requestApproval(sessionId, kind, sink, preview, redactionSet, extra: { destination: string | null; origin: ConsentOrigin })`
- `ShareRpcCtx.respondApproval(requestId, approved, mayAnswer)` → boolean

- [ ] Tests first: `share.create` from `mcp`, `unknown`, `http` → `-32000 ERR_SHARE_FORBIDDEN_CLIENT` and `collectSession` never called; from `cli` and `editor` → proceeds. `share.prune` from `editor` refused, from `cli` runs. `share.approvalRespond` from `mcp` refused; from `editor` passes a predicate that accepts only `origin.clientId === caller.clientId` and refuses `undefined`; from `cli` passes one that accepts anything.
- [ ] Run. Expected: FAIL.
- [ ] Implement. `share.create` computes `destination`: the file path (or `null`), the http endpoint's host via `new URL(ctx.httpSink.url).host` (or `null` when unset), or the peer id.
- [ ] Update existing share tests that call through IPC to declare `cli`.
- [ ] Run `bun test packages/gateway/src/ipc/share-rpc* packages/gateway/src/share`. Expected: PASS.
- [ ] Commit `fix(gateway): only the owner's surfaces start and answer a share, and the editor only its own`.

### Task 3: Absolute `sink.path`

**Files:** Modify `packages/gateway/src/ipc/share-rpc.ts` (`parseSink`). Test in `share-rpc.kinds.test.ts` or a new `share-rpc.sink-path.test.ts`.

**Interfaces — Produces:** `isAbsoluteSharePath(p: string, platform: NodeJS.Platform): boolean`, exported for the test.

- [ ] Tests first: on `win32`, `C:\x\o.json` and `\\h\s\o.json` are accepted, and `\o.json`, `C:o.json`, `o.json` and `""` are refused. On `linux`, `/x/o.json` is accepted and `o.json` and `""` are refused. A file sink with no `path` is accepted.
- [ ] Run, expect FAIL; implement; run, expect PASS.
- [ ] Commit `fix(gateway): a share's file sink takes an absolute path only`.

### Task 4: Targeted send, disconnect, assemble wiring

**Files:** Modify `packages/gateway/src/ipc/types.ts` (optional `notifyKind`), `packages/gateway/src/ipc/server/server.ts`, `packages/gateway/src/share/share-consent-broker.ts` (`ShareApprovalInput` gains `destination` and optional `contentHash`), `packages/gateway/src/platform/assemble.ts` (share wiring and `onClientDisconnected`), `packages/gateway/src/platform/assemble/federation-boot.ts` (forward: `destination` is the peer, `contentHash` included). If `assemble.ts` may not grow, put the share wiring in a new `platform/assemble/share-consent-wiring.ts`. Test `packages/gateway/src/platform/assemble/share-consent-wiring.test.ts`.

- [ ] Tests first, against the wiring function with a fake `IPCServer`: with an origin, only `notify(origin.clientId, …)` is called; without one, only `notifyKind("cli", …)`; `onClientDisconnected(id)` denies that client's pending share. Over a real `createIpcServer` with three connections (`cli` A, `cli` B, `mcp` C): a `share.create` from A reaches A only.
- [ ] Run, expect FAIL; implement; run, expect PASS.
- [ ] Commit `fix(gateway): a share request reaches only its caller, names its destination and dies with it`.

### Task 5: The CLI answers its own request

**Files:** Modify `packages/cli/src/commands/share.ts`. Create `packages/cli/src/commands/share-approval.ts` (validation, rendering, the matching handler) if `share.ts` would pass 500 lines. Test `packages/cli/src/commands/share-approval.test.ts`.

**Interfaces — Produces:**

- `export function renderShareApproval(params: unknown): { readonly ok: true; readonly text: string; readonly requestId: string; readonly sessionId: string; readonly kind: string; readonly contentHash: string | null } | { readonly ok: false }`. It strips control characters and cuts the preview to 2,000 characters with `… (preview cut at 2,000 characters)`.
- `export interface ShareInteractiveDeps extends InteractiveCommandDeps { readonly isTty: () => boolean }`
- `runShareCreateInteractive(deps, args)` and `runShareForwardInteractive(deps, contentHash, peerId)`.

- [ ] Tests first: a matching request prompts once with the destination, the categories and the preview, and answers `true` only on an explicit yes; a cancel answers `false`; a non-matching request is ignored; two requests are prompted one after the other; on a non-TTY no prompt is shown, and stderr gets `approve it with: nimbus share approve <id>`; `--out rel.json` is sent as `path.resolve("rel.json")`; the call uses `INTERACTIVE_RPC_TIMEOUT_MS`.
- [ ] Run, expect FAIL; implement; run `bun test packages/cli/src/commands/share*`, expect PASS.
- [ ] Commit `fix(cli): nimbus share create and forward ask in their own terminal`.

### Task 6: `incident.proposals { store: false }`

**Files:** Modify `packages/gateway/src/incident/remediation.ts` (or a new `incident/proposals-preview.ts` if it would grow past the limit) and `packages/gateway/src/ipc/incident-rpc.ts`. Test `packages/gateway/src/incident/proposals-preview.test.ts`.

**Interfaces — Produces:**

- `export interface DerivedProposalView { readonly id: string; readonly kind: string; readonly toolId: string; readonly input: Readonly<Record<string, unknown>>; readonly confidence: number | null; readonly evidence: unknown }`. Use the draft's own field names and types where they differ.
- `export interface ProposalsPreviewResult extends Omit<ProposalsResult, never> { readonly derived: readonly DerivedProposalView[] }`
- `remediation.preview(ref: string): ProposalsPreviewResult`

- [ ] Tests first: on a record with two derivable proposals, one already stored, `preview` returns the stored one in `proposals` and the other in `derived`. A stored `proposed` row past its expiry reads `expired`. `SELECT COUNT(*)` and `MAX(updated_at_ms)` on `incident_proposal` are unchanged after the call (through the store module's existing readers, no raw SQL in the test beyond what other incident tests do). Over the RPC: `store: "no"` is `-32602`; an `editor` call without `store` writes nothing; a `cli` call without `store` still stores.
- [ ] Run, expect FAIL; implement; run `bun test packages/gateway/src/incident packages/gateway/src/ipc/incident-rpc*`, expect PASS.
- [ ] Commit `feat(gateway): incident.proposals lists without storing when asked, and always for the editor`.

### Task 7: Docs and changelog

**Files:** `docs/architecture.md` (I27, I63), `docs/CHANGELOG.md`, the CLI's share help text if it lists behaviour.

- [ ] Write the entries. Run `bun run preflight:fast`. Expected: PASS.
- [ ] Commit `docs: share consent reaches its caller; incident proposals read without storing`.

---

## Rulings from the plan review (2026-12-22)

These override the tasks above where they differ.

1. **The CLI declares its kind.** Task 5 makes every `nimbus share` subcommand that reaches a gated method (`create`, `forward`, `prune`, `approve`, `reject`) call `declareCliClientKind` first. Without it the Gateway sees `unknown` and refuses. Test: the share client's first call is `session.declareKind { kind: "cli" }`.
2. **D21 moves with the wiring.** Task 4 puts the share consent wiring (send, request, respond, deny on disconnect) in `packages/gateway/src/platform/assemble/share-consent-wiring.ts`. `assemble.ts` calls one function, which takes it below its 1,912 ceiling. The D21 rule in `scripts/structure-audit/invariants/share-sync-index-incident.ts` is updated to that file, with a regex that requires `requestFrom` / `requestVerdictFrom` (the origin-aware request) and `respondIf`. Its tests are updated to match. A test asserts the wiring's `respondApproval` uses `respondIf`: an editor's answer to another origin is `false`.
3. **Forward.** `ForwardShareDeps.requestApproval` gains the share's `contentHash` and the recipient's label as arguments (`packages/gateway/src/share/share-forward.ts`, `federation-rpc.ts`). The forward wiring calls `shareConsent.requestFrom(input, OWNER_PROMPT_TIMEOUT_MS, undefined)`, with the 120 s owner prompt window and no origin, so it goes to `cli` sessions only. A test over a real IPC server checks that a no-origin request reaches `cli` and not `editor`, `ui`, `mcp` or `unknown`.
4. **`dispatchShareRpc` takes the caller inside its context.** `ShareRpcCtx` gains a required `caller: ShareCaller`, and `tryDispatchShareRpc` builds `{ ...rpc, caller: { clientId, kind } }` per call, so the handler map stays `(params, ctx)`. `share-rpc.test.ts` is at its 691-line ceiling. Its context builder gains `caller: { clientId: "c1", kind: "cli" }` in place, and new cases go in `share-rpc.kinds.test.ts`.
5. **The CLI's create and forward run through the interactive path.** `runShare` sends `create` and `forward` to `runShareCreateInteractive` / `runShareForwardInteractive`, over a narrow `ShareInteractiveClient { call; onNotification }` seam like `ExecClient`. `runShareCommand` keeps the other subcommands. `--out` is resolved in the interactive path, so `share.dispatcher.test.ts`, at its ceiling, is untouched. `renderShareApproval` accepts an empty `sessionId` for `kind: "forward"`. Tests cover control-character stripping, the 2,000-character cut and malformed payloads returning `{ ok: false }`. A prompt still open when the call settles is closed: the command ends with the call's result and does not wait for the prompt. Implemented with an `AbortSignal` handed to `ask`; if the prompt library cannot abort, the command exits explicitly once the result is printed.
6. **Proposals within the incident rules.** `preview` lives in `remediation.ts`, the one `incident/` file D46(a) lets import from `connector-writes`. Pure code is moved out of it to a new file to keep it under its 714 ceiling. `incident-rpc.ts` moves its `incident.proposals` parameter parsing into a new helper file for the same reason. `store` is read as: an `editor` → `false` always, whatever it passed; otherwise `p.store === false`. Present and not a boolean is `-32602`. `revive` keeps its validation. Tests cover an `editor` passing `store: true` (writes nothing) and `cli` passing `store: true` (stores).
7. **Docs.** I27 and I63 text is updated in `docs/SECURITY-INVARIANTS.md`, not `architecture.md`, and `packages/gateway/src/security-invariants/i27-share-gate.test.ts` and `i63-editor-kind.test.ts` gain the new cases.
8. **More tests:** the full nine-kind rows of each table; `destination` for a file sink with and without a path, for http (host only, no userinfo, path or query), and for peer and forward; and a real-socket test where the creator disconnects mid-approval, after which nothing is stored or written and a late `approvalRespond` is `{ matched: false }`.
