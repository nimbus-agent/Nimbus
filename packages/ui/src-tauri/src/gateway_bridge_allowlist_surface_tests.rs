//! Which gateway methods the renderer can and cannot call: the settings, data, team and brief
//! surfaces.

use super::*;

#[test]
fn allowlist_ws5a_methods() {
    assert!(is_method_allowed("diag.snapshot"));
    assert!(is_method_allowed("connector.auth"));
    assert!(is_method_allowed("engine.askStream"));
    assert!(is_method_allowed("db.getMeta"));
    assert!(is_method_allowed("db.setMeta"));
}

#[test]
fn allowlist_ws5b_additions() {
    assert!(is_method_allowed("connector.listStatus"));
    assert!(is_method_allowed("index.metrics"));
    assert!(is_method_allowed("audit.list"));
    assert!(is_method_allowed("consent.respond"));
}

#[test]
fn allowlist_ws5c_llm_reads() {
    assert!(is_method_allowed("llm.listModels"));
    assert!(is_method_allowed("llm.getRouterStatus"));
}

#[test]
fn allowlist_ws5c_llm_availability_read() {
    assert!(is_method_allowed("llm.getStatus"));
}

#[test]
fn allowlist_ws5c_llm_writes() {
    assert!(is_method_allowed("llm.pullModel"));
    assert!(is_method_allowed("llm.cancelPull"));
    assert!(is_method_allowed("llm.loadModel"));
    assert!(is_method_allowed("llm.unloadModel"));
    assert!(is_method_allowed("llm.setDefault"));
}

// `llm.use` (embedding-egress-and-task-routing Task 7) writes `[llm.tasks]` in
// nimbus.toml via a CLI-only path (`nimbus llm use`) — deliberately NOT exposed to the
// renderer, unlike the model-lifecycle writes above. A later bulk edit to the llm.*
// allowlist block must not add it silently.
#[test]
fn allowlist_rejects_llm_use() {
    assert!(!is_method_allowed("llm.use"));
}

#[test]
fn allowlist_ws5c_connector_writes() {
    assert!(is_method_allowed("connector.setConfig"));
}

// The owner's opt-in for connector writes, for the model and (since Phase 28 AD3a-1) for outside
// agents, is a terminal act: approving it hands a tool to something that holds no human
// judgement, so a compromised renderer must not be able to ask for it, drop it or read it.
#[test]
fn allowlist_connector_writes_never_renderer() {
    // The names are built, not written whole: a source guard in i07-tauri-allowlist.test.ts
    // forbids the quoted literals anywhere in this file, so the allowlist cannot grow them unseen.
    for m in ["writesEnable", "writesDisable", "writesStatus"] {
        assert!(!is_method_allowed(&format!("connector.{m}")));
    }
}

#[test]
fn allowlist_ws5c_profile_crud() {
    assert!(is_method_allowed("profile.list"));
    assert!(is_method_allowed("profile.create"));
    assert!(is_method_allowed("profile.switch"));
    assert!(is_method_allowed("profile.delete"));
}

#[test]
fn allowlist_ws5c_audit_surface() {
    assert!(is_method_allowed("audit.getSummary"));
    assert!(is_method_allowed("audit.verify"));
    assert!(is_method_allowed("audit.export"));
}

#[test]
fn allowlist_ws5c_telemetry_surface() {
    assert!(is_method_allowed("telemetry.getStatus"));
    assert!(is_method_allowed("telemetry.setEnabled"));
}

#[test]
/// Phase 9 slice 4a: the app updates itself (`desktop_update_*` commands); a desktop
/// gateway defers every update to it, so no `updater.*` method is renderer-callable.
fn allowlist_has_no_gateway_updater_method() {
    assert!(!ALLOWED_METHODS.iter().any(|m| m.starts_with("updater.")));
    assert!(!NO_TIMEOUT_METHODS.iter().any(|m| m.starts_with("updater.")));
    assert!(is_method_allowed("diag.getVersion"));
}

#[test]
fn allowlist_ws5c_data_surface() {
    assert!(is_method_allowed("data.getExportPreflight"));
    assert!(is_method_allowed("data.getDeletePreflight"));
    assert!(is_method_allowed("data.export"));
    // S4-F6 (slice 5a): import reads only a file the owner chose in the native dialog, through
    // `data_import_run`; a renderer-supplied `bundlePath` must never reach the gateway.
    assert!(!is_method_allowed("data.import"));
    assert!(!is_no_timeout_method("data.import"));
    assert!(is_method_allowed("data.delete"));
    assert!(is_no_timeout_method("data.delete"));
}

#[test]
fn allowlist_rejects_vault_and_raw_db_writes() {
    assert!(!is_method_allowed("vault.get"));
    assert!(!is_method_allowed("vault.set"));
    assert!(!is_method_allowed("vault.list"));
    assert!(!is_method_allowed("vault.delete"));
    assert!(!is_method_allowed("vault.listKeys"));
    assert!(!is_method_allowed("db.put"));
    assert!(!is_method_allowed("db.delete"));
    assert!(!is_method_allowed("config.set"));
    assert!(!is_method_allowed("index.rebuild"));

    assert!(!is_method_allowed("index.querySql"));
}

#[test]
fn allowlist_slice4_read_only_surface() {
    assert!(is_method_allowed("admin.status"));
    assert!(is_method_allowed("policy.show"));
    assert!(is_method_allowed("team.auditMerged"));
}

#[test]
fn allowlist_rejects_slice4_privileged_methods() {
    assert!(!is_method_allowed("policy.sign"));
    assert!(!is_method_allowed("policy.trust"));
    assert!(!is_method_allowed("policy.refetch"));
    assert!(!is_method_allowed("team.purge"));
}

#[test]
fn allowlist_chatops_status_read_only() {
    // Slice 5: only the read-only status snapshot is renderer-callable; lifecycle
    // (chatops.start/stop) and chatops.test stay off the Tauri surface (I7).
    assert!(is_method_allowed("chatops.status"));
    assert!(!is_method_allowed("chatops.start"));
    assert!(!is_method_allowed("chatops.stop"));
    assert!(!is_method_allowed("chatops.test"));
}

#[test]
fn allowlist_tribal_read_only() {
    // Slice 6c: only the read-only status + list are renderer-callable; control-plane /
    // mutating ops (start/stop/dismiss/scan/capture) stay CLI-only, off the Tauri surface (I7).
    assert!(is_method_allowed("tribal.status"));
    assert!(is_method_allowed("tribal.list"));
    assert!(!is_method_allowed("tribal.start"));
    assert!(!is_method_allowed("tribal.stop"));
    assert!(!is_method_allowed("tribal.dismiss"));
    assert!(!is_method_allowed("tribal.scan"));
    assert!(!is_method_allowed("tribal.capture"));
}

#[test]
fn allowlist_egress_read_only() {
    // Egress Ledger: only the 4 read verbs are renderer-callable; egress.prune
    // is a mutation and must never be reachable from the renderer (I7).
    assert!(is_method_allowed("egress.head"));
    assert!(is_method_allowed("egress.list"));
    assert!(is_method_allowed("egress.verify"));
    assert!(is_method_allowed("egress.proveWindow"));
    assert!(!is_method_allowed("egress.prune"));
}

#[test]
fn allowlist_audit_agent_door_proof_not_renderer_callable() {
    // Phase 28 AD4: the proof of an outside agent's actions (grouped by the client's own
    // unverified label) is owner-terminal only. It joins neither the renderer allowlist nor
    // the LAN: the audit namespace is off the LAN as a whole.
    assert!(!is_method_allowed("audit.proveByProposer"));
    assert!(!is_method_allowed("audit.listByDoor"));
    // The audit replay (which carries the prompt shown to the owner) is owner-terminal only.
    assert!(!is_method_allowed("audit.replay"));
    // The audit reads the renderer already had are unchanged.
    assert!(is_method_allowed("audit.list"));
    assert!(is_method_allowed("audit.verify"));
}

#[test]
fn allowlist_decisions_brief_only() {
    // S1 decisions: the read-only brief is renderer-callable; the maintenance
    // verbs that rewrite the decision store are not (I7). decisions.rebuild in
    // particular CLEARS every extracted and vetoed row, and both verbs are
    // LAN-forbidden, so neither may reach the renderer.
    //
    // Named explicitly on purpose: allowlist_exact_size alone would stay green
    // if a later change swapped agents.decisions out for decisions.refresh,
    // since the count is unchanged by a one-for-one substitution.
    assert!(is_method_allowed("agents.decisions"));
    assert!(!is_method_allowed("decisions.refresh"));
    assert!(!is_method_allowed("decisions.rebuild"));
    // Role packs Project 5: onboarding reads what the pass has read and found. A read; the
    // two maintenance verbs above stay off.
    assert!(is_method_allowed("decisions.status"));
    for m in ALLOWED_METHODS {
        if m.starts_with("decisions.") {
            assert!(
                *m == "decisions.status",
                "only decisions.status may be exposed: {m}"
            );
        }
    }
}

#[test]
fn allowlist_ownership_brief_only() {
    // S1 ownership: the read-only brief is renderer-callable; the maintenance verb that
    // re-derives the graph is not (I7). ownership.refresh clears and re-emits every
    // ownership edge wholesale, and is LAN-forbidden, so it must not reach the renderer.
    //
    // Named explicitly for the same reason as the decisions test above: allowlist_exact_size
    // alone stays green if a later change swaps agents.ownership out for ownership.refresh,
    // since the count is unchanged by a one-for-one substitution.
    assert!(is_method_allowed("agents.ownership"));
    assert!(!is_method_allowed("ownership.refresh"));
}

#[test]
fn allowlist_negotiate_brief_only() {
    // S1 negotiate: the contribution brief is renderer-callable — the Tauri renderer is a
    // same-machine, owner-initiated surface, which is I7's threat model (renderer XSS), not
    // "arbitrary network caller". It has no maintenance verb to exclude: the agent is purely
    // read-only and writes nothing at all.
    //
    // Named explicitly for the same reason as the decisions/ownership tests above:
    // allowlist_exact_size alone stays green if a later change swaps agents.negotiate out
    // for some other method, since the count is unchanged by a one-for-one substitution.
    //
    // The exclusions this method DOES carry are enforced on the gateway side, not here:
    // agents.negotiate is absent from every external agent surface
    // (EXTERNAL_EXCLUDED_AGENT_METHODS in ipc/agents-rpc.ts) and the MCP tool surface
    // (packages/cli/src/mcp/agent-tools.ts) — not for side effects, which it has none of,
    // but because --person makes it a dossier-builder for any bearer-token holder (or,
    // once ChatOps consumes the same set, for anyone who can read the room).
    assert!(is_method_allowed("agents.negotiate"));
}

#[test]
fn allowlist_preflight_and_premortem_removed() {
    // Role packs Project 4 (I7): the renderer never called these two briefs, and
    // agents.premortem was the one renderer-callable entry that was not purely a read (it
    // writes paused watcher rows plus proposal tombstones into local SQLite). Removed rather
    // than kept for symmetry; the I7 reasoning in docs/SECURITY-INVARIANTS.md stays the rule
    // for any future inert-write entry. premortem.refresh was never renderer-callable.
    assert!(!is_method_allowed("agents.preflight"));
    assert!(!is_method_allowed("agents.premortem"));
    assert!(!is_method_allowed("premortem.refresh"));
}

#[test]
fn allowlist_glossary_brief_only() {
    // S1 glossary: the brief is renderer-callable; neither maintenance verb is (I7).
    // glossary.refresh re-runs the extraction pass and glossary.rebuild clears and
    // re-derives the whole table, so both stay CLI-only and LAN-forbidden.
    //
    // This test was MISSING while the sibling decisions/ownership/premortem tests
    // existed, and docs/SECURITY-INVARIANTS.md asserted all four pairs were named.
    // The gap was real: allowlist_exact_size is unchanged by a one-for-one
    // substitution, so swapping agents.glossary out for glossary.rebuild would have
    // kept the count at 105 with no named assertion left to catch it.
    assert!(is_method_allowed("agents.glossary"));
    assert!(!is_method_allowed("glossary.refresh"));
    assert!(!is_method_allowed("glossary.rebuild"));
}
