export class LanError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "LanError";
    this.rpcCode = rpcCode;
  }
}

const FORBIDDEN_OVER_LAN = new Set([
  "vault",
  "updater",
  "lan",
  "profile",
  "consent", // only the local owner answers a consent prompt
  "filesystem", // Stage 2a — local-only blame-root registration, never over LAN (I5 defense-in-depth)
  "chatops", // Slice 5 — local/Tauri-read-only bot lifecycle; never answerable over the wire
  "tribal", // Slice 6c — local/Tauri-read-only knowledge extraction + owner-HITL capture; never over the wire
  // Slice 8 — share: create is the I27 owner-HITL outbound chokepoint; prune deletes local
  // share_records rows; approvalRespond is the LOCAL owner answering a publish-approval prompt.
  // All three are local/CLI-only (full-method forbid) — admitting approvalRespond over the wire
  // would let a remote peer approve an outbound publish, defeating the LOCAL-owner gate (I27).
  // The reads (share.verify/list/get/pubkey) stay admitted by default-allow.
  // Layered-config provenance: reveals which layer set which key (file paths, pack ids). Local-only.
  // `config.validate` stays LAN-callable, unchanged.
  "config.explain",
  "share.create",
  "share.prune",
  "share.approvalRespond",
  // S2 slice 1 — exec: the WHOLE namespace, not selected methods. `exec.run` is RCE-class by
  // definition (it is the arbitrary-code-execution surface, a stronger case than
  // connector.addMcp), and `exec.approvalRespond` is the LOCAL owner answering an execution
  // prompt -- admitting it over the wire would let a paired peer approve arbitrary code running
  // on the owner's machine, defeating the entire I33 gate. There are no read verbs here to
  // preserve, so the namespace forbid costs nothing.
  "exec",
  // Phase 10 IaC drift D2 (OR-DRIFT-1) — the WHOLE namespace. `iac.driftCheck` runs a Terraform plan with
  // the owner's cloud credentials in an approved workdir with no prompt; the ruling confines it to the
  // owner's CLI, so a paired peer may neither start one nor read the findings (`iac.driftLatest`).
  "iac",
  // I72 (f): the whole namespace. `access.draft` writes to the owner's repository on their approval.
  "access",
  // Phase 10 long-term episodic memory (OR-S4-MEM, I61) - the WHOLE namespace. `memory.list` returns digests of
  // the owner's private conversations and `memory.forget` deletes them; both are the owner's own CLI and
  // desktop, so a paired peer may neither read nor erase them.
  "memory",
  // S2 slice 2 — computer-use: the WHOLE namespace, matching exec. `computer.act` drives the
  // owner's browser, and `computer.approvalRespond` is the LOCAL owner answering an actuation
  // prompt — admitting it would let a paired peer approve actions on the owner's machine,
  // defeating the entire I35 gate. There are no read verbs here worth preserving.
  "computer",
  // S2 multimodal I/O (PR 1) — the WHOLE namespace, matching exec/computer. `media.understand`
  // reads local files (audio/video under `[[filesystem.roots]]`) and spawns ffmpeg/whisper
  // subprocesses on the owner's machine; admitting it over the wire would let a paired peer
  // trigger that local file access and process spawn on the owner's behalf. There are no read
  // verbs here worth preserving. PR 4 adds three more served methods to this namespace —
  // `media.allowRemote`, `media.grants.list`, `media.grants.revoke` — and all three stay covered
  // by this SAME namespace forbid rather than needing their own entries: consent to send a user's
  // photos to a third party is the local owner's to give, and a peer must never be able to grant
  // it, nor to ENUMERATE which artifacts the owner has already exposed (`media.grants.list`
  // writes nothing, but leaks exactly that).
  "media",
  // S2 overnight agent fleets — the WHOLE namespace, matching exec/computer/media. `fleet.runNow`
  // would let a paired peer spend the owner's CPU (and, under `[fleet] allow_remote`, the owner's
  // frontier-model budget) on unattended work the owner is by definition not present to watch;
  // `fleet.briefs`/`fleet.show` would hand that peer last night's synthesised answers over the
  // owner's private index, which is the whole index restated in prose. There are no read verbs
  // here worth preserving over the wire — a peer with a legitimate question has `federation.ask`,
  // which goes through the I17 query gate.
  "fleet",
  // `oncall.pushed*` and `oncall.now` (the indexed on-call shifts, Phase 10 MB3) — the on-call pushed
  // brief (2026-10-02). The WHOLE namespace: briefs carry the
  // owner's incident, assignees and deploy history, and `pushedRetry` runs an agent. `agents.oncall`
  // is a different namespace and is unaffected.
  "oncall",
  // `statuspage.model` (Phase 17): the page model behind `nimbus statuspage draft`. It restates the owner's
  // open incidents, on-call shifts and DORA scorecard, and is CLI-only (the owner decides what to publish).
  "statuspage",
  // `flags.list` / `flags.show` (Phase 8 S2a): the owner's feature flags and which are stale, from the local index.
  // CLI-only; a peer has no reason to enumerate the owner's flag inventory.
  "flags",
  // `services.list` / `services.show` (Phase 8 S1d-1): the owner's service catalog (declared services, catalog-info
  // owners, CODEOWNERS), from the local index. CLI-only; a peer has no reason to enumerate the owner's services.
  "services",
  // `deps.auditHistory` (Phase 12 slice 8): the owner's package version history per repository, with the incidents
  // that followed each version, from the local index. The whole namespace: a peer has no reason to read it.
  "deps",
  // `items.resolve` / `items.fetch` (Phase 8.5) - the WHOLE namespace: resolve reveals what the owner's index holds,
  // and fetch makes a credentialed outbound call with the owner's connector tokens. Owner surfaces only.
  "items",
  // `session.setTitle` / `session.setPinned` (Phase 8.5) - the owner's labels on the owner's own chat sessions, served
  // to the owner's read kinds only (I63); a pin also keeps a session past the TTL prune. Full methods: the rest of
  // `session.*` keeps its existing reach.
  "session.setTitle",
  "session.setPinned",
  // `engine.getSessionTranscript` (Phase 8.5) - a session's chat text, verbatim from the audit log. Served to the
  // owner's read kinds only (I63). The full method: the rest of `engine.*` keeps its existing reach.
  "engine.getSessionTranscript",
  // `cost.anomalies` and `cost.waste` (Phase 10 FinOps) - the WHOLE namespace. Daily spend per cloud service, team and
  // account, and the owner's waste candidates, restate the owner's cost index; a peer with a legitimate question has `federation.ask`.
  "cost",
  // `briefing.*` (Phase 10 MB5) - the WHOLE namespace. The morning briefing restates the owner's pull
  // requests, incidents, mail subjects, calendar and on-call: the whole index in prose. `briefing.runNow`
  // also composes and shows a notification. A peer with a legitimate question has `federation.ask`.
  "briefing",
  // `incident.*` (Phase 10 IC3) - the WHOLE namespace. An incident record restates capped titles of the
  // owner's incidents, alerts, chat messages, deployments and pull requests, and `incident.assemble` writes
  // one. A peer with a legitimate question has `federation.ask`.
  "incident",
  // `prreview.run` (Phase 10 "Automated PR pre-review") - the WHOLE namespace. The brief quotes the owner's
  // own past review text and restates the repository's merged history; a peer has `federation.ask`.
  "prreview",
  // S2 runtime tool generation — the WHOLE namespace, matching exec/computer/media/fleet.
  // `toolgen.create` is RCE-class by definition (it registers model-authored code that then runs),
  // and `toolgen.approvalRespond` is the LOCAL owner answering a registration prompt — admitting it
  // over the wire would let a paired peer approve LLM-authored code running on the owner's machine
  // with the owner's credentials, defeating the entire I39 gate. `toolgen.list` would enumerate
  // which tools and which hosts the owner has approved. No read verb here is worth preserving.
  "toolgen",
  // Extension registries (PR 3): `registry.add` pins a trust root behind the LOCAL owner's HITL
  // prompt, and the rest drive outbound fetches. The WHOLE namespace is off the LAN (the desktop
  // reaches only `list`, `search` and `info`, through the local bridge, S4 marketplace tile).
  "registry",
  // The trust layer's status and feed refresh: CLI-only, like the registries it guards.
  "trust",
  // Role packs: `pack.install` writes the owner's config behind the LOCAL owner's HITL prompt.
  // The WHOLE namespace is CLI-only.
  "pack",
  // `nimbus explain last` — the WHOLE namespace, matching exec/computer/media/fleet/toolgen.
  // The record carries the owner's question VERBATIM and the titles of items retrieved from the
  // owner's private index, so a peer asking "explain the last ask" would receive the OWNER's ask.
  // This set is a DENYLIST — everything not named here is allowed — so the entry is what makes
  // the exclusion real. There are no read verbs in this namespace worth preserving.
  "ask",
  "audit", // exfiltration-class namespace
  "data", // exfiltration-class namespace
  "security", // exfiltration-class — credential locations must not leak to LAN peers
  // Phase 12 slice 2: a full-method entry (the `agents` namespace stays admitted). A ranked map of
  // exploitable weaknesses is exfiltration-class, for the reason the `security` namespace is.
  "agents.security",
  // Phase 12 Wave 2: the same, for cloud accounts and clusters.
  "agents.posture",
  // Phase 12 Wave 3 (I73): the sign-ins of colleagues.
  "agents.securityIncident",
  // Phase 12 Wave 4 (I70): what is shipped unsigned, and the names of private packages.
  "agents.supplyChain",
  "agents.accessReview",
  // Phase 12 slice 7: live GitHub searches on the owner's token (I66) and a map of the owner's importing files.
  "agents.depsUpdate",
  "connector.addMcp", // full method — arbitrary command execution over network
  // CLI-only: lists/calls an owner-registered user MCP (I42)
  "connector.userMcpTools",
  "connector.userMcpCall",
  "connector.detectLocalAuth", // full method — reads the owner's local CLI logins
  "connector.adoptLocalAuth", // full method — copies/points credentials into the owner's Vault
  // Model connector write opt-in: the owner decides what the model may propose; CLI-only
  "connector.writesEnable", // HITL-gated grant of model write tools
  "connector.writesDisable", // narrows the grant
  "connector.writesStatus", // which services the owner opted in
  "extension.checkForUpdates", // T2 PR 3 — CLI-only auto-update detection
  "extension.update", // T2 PR 3 — CLI-only auto-update apply (HITL-gated)
  // Extension management is local/CLI-only — never reachable over the LAN channel (I5
  // defense-in-depth). extension.install is RCE-class (arbitrary code); enable/disable/remove
  // are also fully forbidden here, not merely write-gated, matching connector.addMcp.
  "extension.install",
  "extension.enable",
  "extension.disable",
  "extension.remove",
  "extension.approveRun", // approves running third-party code unattended — CLI-only, like install
  "extension.revokeRun", // CLI-only alongside approveRun
  "session.prove", // the local proven-channel handshake (design 2026-12-02 §5.2) — local socket only
  "session.proveClient",
  // Owner ruling 2026-12-03 (IPC secrets S4): connector credentials enter only through a local
  // client that proved the gateway (I62). The LAN server dispatches federation methods only, so
  // a peer never reached connector.auth; naming it here keeps that true if the LAN ever routes more.
  "connector.auth",
  "extension.credentialSet", // writes an extension's credential into the owner's Vault — CLI-only
  "extension.credentialStatus", // which of an extension's credentials are set — CLI-only, like set
  "extension.eval", // runs an installed extension's eval suites in the sandbox — owner-approved, CLI-only
  "extension.audit", // observed network evidence (V81) never leaves the machine; CLI-only read
  "extension.verifyProvenance", // offline provenance re-check of an installed copy; CLI-only read
  "extension.rehash", // adopts on-disk bytes as trusted — gated like an install, CLI-only
  // Connector migration (connector-unbundling spec § 7.2): `accept` installs signed code, grants it a
  // run and points it at the owner's existing Vault credential in ONE `extension.migrate` approval;
  // `decline`/`retry` change whether that happens and `list` names which connectors the owner
  // configured. Each method is named explicitly — this set is a DENYLIST, so an unnamed method
  // would be callable — and all four stay off the LAN. Locally, `list` and `accept` are also the
  // desktop's (I46: accept by id alone, under the baked whitelist); `decline`/`retry` are CLI-only.
  "migration.list",
  "migration.accept",
  "migration.decline",
  "migration.retry",
  // The owner's own SQL reads any table, those included whose namespace is refused here by name (I61, I72, I73).
  // The LAN server routes federation methods only; naming it keeps that true if it ever routes more.
  "index.querySql",
  "index.reembed", // T6 PR 3 — write-class index method (writes embedding_chunk + vec_items_*)
  "index.reembedCancel", // T6 PR 3 — paired cancel for the long-running reembed job
  // index.rebody is a STRONGER case than reembed: reembed only recomputes local embeddings
  // (embedding_chunk + vec_items_*, pure local CPU work). rebody clears a connector's sync
  // watermark and drives an outbound re-sync against the user's connected third-party services
  // (Notion/Confluence/Jira/etc.) — potentially tens of thousands of API requests spent against
  // the OWNER's own credentials and rate-limit quota. A paired LAN peer must never be able to
  // trigger that on the owner's behalf, so both are fully forbidden (I5 defense-in-depth).
  "index.rebody",
  "index.rebodyCancel",
  // index.regraph is a write-class index method too: it re-runs the graph populator over every
  // indexed row, upserting entities and clearing and re-emitting relations (graph/regraph.ts).
  // The `index.*` namespace is default-allow for READS, so without this entry any paired peer
  // could churn the owner's relationship graph on demand. Fully forbidden, like reembed/rebody
  // and the glossary/decisions/ownership passes, not merely write-gated (I5 defense-in-depth).
  "index.regraph",
  // Glossary on-demand passes are write-class and local-only: refresh spends the
  // owner's local model, rebuild TRUNCATES both glossary tables and deletes every
  // projected item. The denylist is default-allow, so omitting this would leave a
  // paired peer able to wipe the glossary. The read-only `agents.glossary` stays
  // admitted, like every other agent.
  "glossary",
  // Decisions on-demand passes are the direct analogue of glossary's: refresh spends the
  // owner's local model, rebuild clears decision_record, decision_evidence and the pass
  // watermark — vetoes included, and a veto is permanent by design, so this is the sole
  // recovery path for one. The denylist is default-allow, so omitting this would leave a
  // paired peer able to wipe every stored decision and every veto. The read-only
  // `agents.decisions` stays admitted, like every other agent.
  "decisions",
  // Ownership on-demand passes are the analogue of glossary's and decisions': a refresh
  // clears and re-emits every `owns`/`contains`/`tracks_remote`/`belongs_to` edge the pass
  // owns, wholesale. The denylist is default-allow, so omitting this would leave a paired
  // peer able to churn the owner's ownership graph on demand. The read-only
  // `agents.ownership` stays admitted, like every other agent.
  "ownership",
  // Pre-mortem theme pass (Spine S1) — the direct analogue of decisions'/ownership's on-demand
  // refresh: it writes local `theme` rows and spends the owner's local model budget. It also has
  // NO counterpart in this namespace: the `agents.premortem` brief lives in the separate
  // `agents.*` namespace, unaffected by forbidding this one. (That brief is NOT read-only — it
  // proposes paused watcher rows — but it is excluded from the LAN-reachable surfaces on its own
  // terms, not by this entry.) So forbidding the whole `premortem` namespace costs no legitimate
  // LAN caller anything.
  "premortem",
  // Zero-config onboarding — `nimbus init`'s local demo hint (a file:line from
  // THIS machine's index). A paired peer has no use for it, so it is local/CLI-only
  // rather than riding the `index.*` default-allow for reads (I5 defense-in-depth).
  "index.demoSymbol",
  // `nimbus init`'s question before it restarts the gateway: how busy this machine is, and whether a
  // folder is indexed here. Local owner only.
  "gateway.restartCheck",
  // Federation: management methods and local asker entrypoints are local/Tauri-only.
  //
  // This is a DENYLIST, so the admitted set is "every served handler minus what is listed here"
  // and it GROWS whenever a handler is added to federation-rpc.ts. Until 2026-08-16 this comment
  // named only the first two answering methods — true when written, wrong by eleven by the time
  // anyone read it again. The real admitted set is fourteen, including invoke, preflight, purge,
  // shareReceive and freeBusy, each with its own gate
  // (see the notes further down). `audit:status-drift` now derives the set and fails if this
  // comment or the I17 section claims a smaller one, because prose was the only place it was
  // written down.
  "federation.discover",
  "federation.pair",
  "federation.peers",
  "federation.namespace.publish",
  "federation.namespace.grant",
  "federation.namespace.revoke",
  "federation.consentRespond", // local/Tauri-only owner action — never answerable over the wire
  "federation.ask", // local-only asker entrypoint (sends over the wire to a peer); not answerable
  "federation.askExpertise", // local-only asker entrypoint; not answerable
  "federation.askInvoke", // local-only asker entrypoint (Slice 2 team-vault invoke); not answerable
  "federation.shareForward", // local-only asker entrypoint (sends a share over the wire); not answerable
  // NOTE: federation.purge (Slice 4 GDPR serve) is deliberately NOT forbidden here — like
  // federation.query/expertise/invoke it is an ANSWERING method (a paired peer asks this gateway to
  // erase a user's contributions). It is HITL-gated inside the handler (the local operator must
  // approve via the consent broker before anything is deleted), so it is safe over the wire.
  // Team Vault + multi-user/quorum HITL (Slice 2). The management surfaces are local/CLI/Tauri-only;
  // only the wire methods federation.invoke / federation.quorumRespond / federation.approvalRespond /
  // federation.requestApproval are answerable over the wire (federation.invoke gated by I19 RBAC +
  // quorum; federation.requestApproval is the delegate answering an owner's routed HITL approval —
  // it forces the owner peerId from the authenticated session (I17/R1), audits its own decision, and
  // returns only { approved }, never secret material; the owner re-checks delegate authority via I20).
  // `scheduling.*` (Phase 10, OR-S4-SCHED, I17 (b)): the WHOLE namespace. `scheduling.ask` is the local asker
  // entrypoint (it sends `federation.freeBusy` to a peer) and `scheduling.respond` is the LOCAL owner answering a
  // free/busy prompt: admitting it over the wire would let a paired peer approve its own request. The answering
  // method itself, `federation.freeBusy`, is admitted and goes through the gate in `federation/free-busy-gate.ts`.
  "scheduling",
  "team", // team.auditMerged (local-only asker; fans out federation.auditExport) and team.revokePeer (owner write); never over LAN
  "teamvault", // teamvault.put/delete/grant/revoke/list — secret + RBAC management, never over LAN
  // Phase 12 Wave 5 (`nimbus panic`) — the WHOLE namespace. `policy.freeze` stops this peer trusting
  // a possibly stolen anchor, and `policy.trust`/`sign`/`refetch` decide which anchor is trusted: a
  // paired peer (possibly the suspect laptop itself) must do none of them. Nothing dispatches
  // `policy.*` over the LAN today (the LAN server answers federation methods only), so the forbid
  // costs nothing and keeps a future LAN dispatcher from admitting them by default.
  "policy",
  // Phase 12 Wave 5 (`nimbus panic`) — the WHOLE namespace. `panic.run` stops the LAN listener and
  // rotates the identity key a paired peer (possibly the stolen laptop) authenticates with, and
  // `panic.plan` names every peer and credential; the owner's CLI and desktop only.
  "panic",
  // Customer-data guard (Phase 12 Wave 5) - the WHOLE namespace. `guard.rebuild` rewrites every fingerprint
  // and `guard.status` describes what the owner holds about customers: the owner's CLI and desktop only.
  "guard",
  "honeytoken", // which decoys are planted, and where: it would tell a thief what not to use
  "hitl", // hitl.delegate/revokeDelegation/listDelegations/pendingQueue — local owner control only
  // Identity & SCIM (Slice 3): all management/read methods are local/CLI/Tauri-only — never over LAN.
  "identity.login",
  "identity.status",
  "identity.logout",
  "identity.bind",
  "identity.unbind",
  "identity.listBindings",
  "scim.status",
  "scim.setToken",
  "scim.listUsers",
  "scim.deprovision",
  // Web clipper (I30): clip.pair opens the owner-only PairingWindowController window and returns
  // the one-time code in its RPC response. Admitting it over LAN (the denylist is default-allow)
  // would let an already-paired LAN peer call clip.pair itself, read the code back, then POST it
  // to /v1/clips/pair/confirm and mint its own Vault-stored bearer token — never routing through
  // the owner running `nimbus clip pair`, which defeats I30's owner-opened-window requirement.
  // The whole namespace is forbidden (not just clip.pair): clip.status/list/delete are local-CLI
  // surfaces too (the browser extension talks to the bearer-authed HTTP surface, never LAN
  // JSON-RPC), so forbidding the namespace costs no legitimate caller anything.
  "clip",
  "demo", // the demo seeder — local CLI only (I41)
  // `nimbus wow` — a paired peer has no use for this machine's tour plan or listener list.
  "tour",
  "locality",
  // The agent + connector catalog (`nimbus catalog`): owner presentation, local CLI/desktop only.
  "catalog",
  // OS notifications (pre-S3 item E): a paired peer must not raise toasts on this desktop, nor learn
  // whether its owner can see them. CLI-only.
  "notifications",
  // MCP capture sink (I28): agent notes and their owner review are local-only surfaces.
  "capture",
  "captures",
  // Phase 28 AD2: the owner's queue of agent proposals and the one-step approval. This set is a
  // DENYLIST, so a new namespace is LAN-reachable by default; approving is the local owner's act.
  "approvals",
  // Phase 10 SA3 (I55): standing approval rules. The WHOLE namespace is local-only: creating or
  // resuming a rule is the local owner's approval, and a rule decides whether a write runs without
  // a prompt, so no paired peer may read, create, pause or revoke one (this set is a denylist).
  "standing",
  // Phase 10 SA4: resuming a workflow run that is blocked on an approval re-runs its write step on
  // the owner's socket, so no paired peer may name it, whatever its `writeAllowed` (not in
  // WRITE_METHODS on purpose: a write grant must not be enough).
  "workflow.resume",
  // Signed workflow import and export (I59): minting a signed bundle with the owner's key and writing a
  // workflow from one are the local owner's acts. Not in WRITE_METHODS on purpose.
  "workflow.import",
  "workflow.export",
  // NOTE: egress.prune is deliberately NOT forbidden here — like federation.purge above, it is
  // HITL-gated inside its own handler (handlePrune in egress-rpc.ts calls
  // ctx.requestPruneApproval(beforeTs) and returns { approved: false, prunedCount: 0 } on denial),
  // so a LAN caller only ever triggers an owner consent prompt and can never prune unilaterally.
  // Listing it here would be redundant, not a fix — don't "fix" it by adding it to this set.
]);

const WRITE_METHODS = new Set([
  "engine.ask",
  "engine.askStream",
  "connector.sync",
  "connector.remove",
  "connector.addMcp",
  "connector.writesEnable",
  "connector.writesDisable",
  "connector.userMcpCall",
  "connector.setConfig",
  "connector.setInterval",
  "watcher.create",
  "watcher.update",
  "watcher.delete",
  "workflow.run",
  "workflow.save",
  "workflow.unschedule",
  "workflow.delete",
  "extension.enable",
  "extension.remove",
  "data.import",
  // Also forbidden by the `items` namespace entry above; named here so narrowing that entry to
  // selected methods would still leave a read-only peer refused (I5 defence in depth).
  "items.fetch",
]);

export interface LanPeerContext {
  peerId: string;
  writeAllowed: boolean;
}

export function checkLanMethodAllowed(method: string, peer: LanPeerContext): void {
  const ns = method.split(".")[0] ?? "";
  if (FORBIDDEN_OVER_LAN.has(ns) || FORBIDDEN_OVER_LAN.has(method)) {
    throw new LanError(-32601, `ERR_METHOD_NOT_ALLOWED: ${method} is not callable over LAN`);
  }
  if (WRITE_METHODS.has(method) && !peer.writeAllowed) {
    throw new LanError(
      -32603,
      `ERR_LAN_WRITE_FORBIDDEN: peer ${peer.peerId} lacks write permission for ${method}`,
    );
  }
}
