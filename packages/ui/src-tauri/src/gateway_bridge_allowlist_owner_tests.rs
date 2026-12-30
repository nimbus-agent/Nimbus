//! Which gateway methods the renderer can and cannot call where the far side of a namespace is an
//! owner act: registry, incident, on-call, briefing, captures, approvals, standing rules, extensions,
//! fleet, role packs and migration.

use super::*;

#[test]
fn allowlist_registry_reads_only() {
    // S4 marketplace tile: the renderer may browse registries (list, search, info) and nothing
    // else. Adding a trust root, refreshing, removing, installing or cloning stays a terminal
    // act: a compromised renderer also draws the consent popup (B1 chain C1).
    for m in [
        "registry.add",
        "registry.remove",
        "registry.refresh",
        "registry.install",
        "registry.cloneSource",
    ] {
        assert!(!is_method_allowed(m), "{m} must not be renderer-callable");
    }
    let registry: Vec<&&str> = ALLOWED_METHODS
        .iter()
        .filter(|m| m.starts_with("registry."))
        .collect();
    assert_eq!(
        registry,
        vec![&"registry.info", &"registry.list", &"registry.search"]
    );
}

#[test]
fn allowlist_incident_reads_only() {
    // Phase 10 IC10a and IC10b: only the five reads join the renderer; `assemble` runs the engine
    // and the write-class methods never will (I7). The exact `incident.` set is pinned, since a
    // one-for-one swap would keep allowlist_exact_size. `iac.driftCheck` (a plan child) stays off.
    assert!(is_method_allowed("iac.driftLatest") && !is_method_allowed("iac.driftCheck"));
    assert!(is_method_allowed("incident.list"));
    assert!(is_method_allowed("incident.get"));
    assert!(is_method_allowed("incident.timeline"));
    assert!(is_method_allowed("incident.proposals"));
    assert!(is_method_allowed("incident.findings"));
    for m in [
        "incident.assemble",
        // Phase 10 IC5a (I57 (b)): the renderer can already answer a consent prompt, so it must not
        // also START an engine action or flip advisory mode.
        "incident.advisory",
        "incident.advisorySet",
        "incident.remediate",
        // Phase 17: the dry run reads with the owner's credentials; CLI only.
        "incident.dryRun",
        "incident.undo",
        "incident.causeSet",
        "incident.causes",
        "incident.export",
        "incident.replay",
        // Phase 10 IC9b: the update send STARTS an owner post; the draft and the queue stay CLI-only.
        "incident.update",
        "incident.updateSend",
        "incident.updateQueue",
        "audit.replay",
    ] {
        assert!(!is_method_allowed(m), "{m} must not be renderer-callable");
    }
    let incident: Vec<&&str> = ALLOWED_METHODS
        .iter()
        .filter(|m| m.starts_with("incident."))
        .collect();
    assert_eq!(
        incident,
        vec![
            &"incident.findings",
            &"incident.get",
            &"incident.list",
            &"incident.proposals",
            &"incident.timeline"
        ]
    );
    for m in [
        "incident.list",
        "incident.get",
        "incident.timeline",
        "incident.proposals",
        "incident.findings",
    ] {
        assert!(!is_no_timeout_method(m));
    }
}

#[test]
fn allowlist_oncall_reads_only() {
    // Phase 17 W2 PR 3: the desktop panel reads pushed briefs. pushedRetry spawns an agent run
    // on the owner's behalf and stays CLI-only (I7); named on both sides because a one-for-one
    // swap would keep allowlist_exact_size unchanged.
    assert!(is_method_allowed("oncall.now"));
    assert!(is_method_allowed("oncall.handoff"));
    assert!(is_method_allowed("oncall.pushedList"));
    assert!(is_method_allowed("oncall.pushedGet"));
    assert!(!is_method_allowed("oncall.pushedRetry"));
    assert!(!is_no_timeout_method("oncall.now"));
    assert!(!is_no_timeout_method("oncall.handoff"));
    assert!(!is_no_timeout_method("oncall.pushedList"));
    assert!(!is_no_timeout_method("oncall.pushedGet"));
}

#[test]
fn allowlist_briefing_reads_only() {
    // Phase 10 MB5: the desktop reads the morning briefing. briefing.runNow composes one and shows a
    // notification on the owner's machine, so it stays CLI-only (I7); named on both sides because a
    // one-for-one swap would keep allowlist_exact_size unchanged.
    assert!(is_method_allowed("briefing.get"));
    assert!(is_method_allowed("briefing.latest"));
    assert!(is_method_allowed("briefing.list"));
    assert!(is_method_allowed("briefing.status"));
    assert!(!is_method_allowed("briefing.runNow"));
    assert!(!is_no_timeout_method("briefing.get"));
    assert!(!is_no_timeout_method("briefing.latest"));
    assert!(!is_no_timeout_method("briefing.list"));
    assert!(!is_no_timeout_method("briefing.status"));
}

#[test]
fn allowlist_captures_reads_only() {
    // S3 capture sink follow-up: the desktop Captures page lists and shows captures. Every
    // owner verb (accept/reject/revoke/purge) stays CLI-only, and the MCP-client door
    // (capture.submit/status/state) is never the renderer's (I7, I28).
    assert!(is_method_allowed("captures.list"));
    assert!(is_method_allowed("captures.get"));
    // One assert per name (not an array of string literals), so the source-level twin in
    // i07-tauri-allowlist.test.ts can grep for an allowlist ENTRY line without matching these.
    assert!(!is_method_allowed("captures.accept"));
    assert!(!is_method_allowed("captures.reject"));
    assert!(!is_method_allowed("captures.revoke"));
    assert!(!is_method_allowed("captures.purge"));
    assert!(!is_method_allowed("capture.submit"));
    assert!(!is_method_allowed("capture.status"));
    assert!(!is_method_allowed("capture.state"));
    assert!(!is_no_timeout_method("captures.list"));
    assert!(!is_no_timeout_method("captures.get"));
}

#[test]
fn allowlist_approvals_reads_and_decline_never_approve() {
    // Phase 28 AD2 (I7, I28): the Approvals page reads the owner's queue and declines, which only
    // narrows. `approvals.approve` is never the renderer's: the shell's `approve_proposal` sends it,
    // after dialogs the operating system draws (owner ruling 2026-12-23). The two MCP client
    // reads (capture.mine, the client's own list, and capture.describe, AD3a-2b, the types the
    // door accepts) are never the renderer's either. One assert per name, as above.
    assert!(is_method_allowed("approvals.list"));
    assert!(is_method_allowed("approvals.get"));
    assert!(is_method_allowed("approvals.decline"));
    assert!(!is_method_allowed("approvals.approve"));
    assert!(!is_method_allowed("capture.mine"));
    assert!(!is_method_allowed("capture.describe"));
}

#[test]
fn allowlist_standing_reads_and_narrowing_only() {
    // Phase 10 SA3 (I55): the desktop lists, shows and reads the fires of a standing approval
    // rule and may pause or revoke one (each only NARROWS what runs unprompted). Creating or
    // resuming a rule widens it, and is the owner's CLI on the local socket alone (I7).
    assert!(is_method_allowed("standing.list"));
    assert!(is_method_allowed("standing.show"));
    assert!(is_method_allowed("standing.fires"));
    assert!(is_method_allowed("standing.pause"));
    assert!(is_method_allowed("standing.revoke"));
    // Phase 10 SA5: the desktop lists approval-learning suggestions and dismisses one (a
    // narrowing); turning one into a rule is `standing.create`, which it can never call.
    assert!(is_method_allowed("standing.suggestions"));
    assert!(is_method_allowed("standing.dismissSuggestion"));
    assert!(!is_method_allowed("standing.create"));
    assert!(!is_method_allowed("standing.resume"));
    assert!(!is_no_timeout_method("standing.list"));
    assert!(!is_no_timeout_method("standing.revoke"));
}

#[test]
fn allowlist_connector_auth_not_start_auth() {
    // A one-for-one substitution, 105 → 105: `connector.startAuth` (the S4-F2 deprecated
    // alias, removed from the gateway on 2026-09-10) out, `connector.auth` (the real method,
    // and the one the onboarding page now calls) in. allowlist_exact_size cannot see a swap,
    // so both halves are asserted by name — and the negative half matters most: an allowlist
    // entry whose gateway handler no longer exists fails every renderer call with -32601,
    // which is the exact shape S4-F2 was filed for.
    assert!(is_method_allowed("connector.auth"));
    assert!(!is_method_allowed("connector.startAuth"));
}

#[test]
fn allowlist_excludes_user_mcp_list_and_call() {
    // I42: listing and calling an owner-registered user MCP server's tools is CLI-only.
    // `connector.userMcpCall` runs an arbitrary owner-registered process's tool, so it is
    // RCE-adjacent (I7); `connector.addMcp`, which registers that process, is absent too.
    assert!(!is_method_allowed("connector.userMcpTools"));
    assert!(!is_method_allowed("connector.userMcpCall"));
    assert!(!is_method_allowed("connector.addMcp"));
}

#[test]
fn allowlist_extension_enable_but_never_approve_run() {
    // I43: an installed extension's code runs only under a run grant, and only the CLI can
    // create one (`extension.approveRun`, behind the `extension.run` HITL approval).
    // `extension.enable` stays renderer-callable because it only resumes code the owner already
    // approved — the next spawn still re-verifies the tree, the grant and the signature.
    assert!(is_method_allowed("extension.enable"));
    assert!(!is_method_allowed("extension.approveRun"));
    assert!(!is_method_allowed("extension.revokeRun"));
    // An extension's credentials are set and inspected from the CLI only: `credentialSet`
    // writes the owner's Vault (behind a `vault.set` prompt) and `credentialStatus` says
    // which secrets exist, like `vault.*`, which is off the list too.
    assert!(!is_method_allowed("extension.credentialSet"));
    assert!(!is_method_allowed("extension.credentialStatus"));
    // Observed network evidence (V81) is read from the CLI only; it is not renderer-callable.
    assert!(!is_method_allowed("extension.audit"));
}

#[test]
fn allowlist_fleet_reads_only() {
    // Role packs Project 4 (I7). The desktop reads stored fleet briefs, so exactly
    // `fleet.briefs` and `fleet.show` are renderer-callable. Both return local SQLite text
    // the renderer could already regenerate through the `agents.*` reads it holds, so they
    // widen nothing. Every other fleet method stays off: `fleet.runNow` spends the
    // machine's resources, and `fleet.digest`/`fleet.status`/`fleet.list` are terminal
    // surfaces. A scan over every `fleet.` entry, so a later one-off addition is caught here
    // rather than only by the total staying unchanged.
    for m in ALLOWED_METHODS {
        if m.starts_with("fleet.") {
            assert!(
                *m == "fleet.briefs" || *m == "fleet.show",
                "only fleet.briefs and fleet.show may be Tauri-exposed (I7): {m}"
            );
        }
    }
    assert!(is_method_allowed("fleet.briefs"));
    assert!(is_method_allowed("fleet.show"));
    assert!(!is_method_allowed("fleet.runNow"));
    assert!(!is_method_allowed("fleet.digest"));
    assert!(!is_method_allowed("fleet.status"));
    assert!(!is_method_allowed("fleet.list"));
}

#[test]
fn allowlist_pack_list_and_install_only() {
    // Role packs Project 4 + 5 (I7, I47): the desktop lists packs and, from onboarding,
    // installs a BUNDLED pack by id behind the owner's `pack.install` approval; the gateway
    // refuses the local-file form from a renderer connection. Removing a pack stays in a
    // terminal, and `pack.show` is not needed. A scan so a later `pack.*` addition cannot
    // slip in.
    for m in ALLOWED_METHODS {
        if m.starts_with("pack.") {
            assert!(
                *m == "pack.list" || *m == "pack.install",
                "only pack.list and pack.install may be Tauri-exposed (I7): {m}"
            );
        }
    }
    assert!(is_method_allowed("pack.list"));
    assert!(is_method_allowed("pack.install"));
    assert!(is_no_timeout_method("pack.install"));
    assert!(!is_method_allowed("pack.remove"));
    assert!(!is_method_allowed("pack.show"));
}

#[test]
fn allowlist_role_pack_desktop_reads() {
    // Role packs Project 4 (I7): the catalog read and the three read-only briefs the
    // role-pack desktop pages render.
    assert!(is_method_allowed("catalog.list"));
    assert!(is_method_allowed("agents.oncall"));
    assert!(is_method_allowed("agents.standup"));
    assert!(is_method_allowed("agents.changelog"));
}

#[test]
fn allowlist_migration_list_and_accept_only() {
    // I46: the desktop answers a pending connector migration with `migration.accept`, which
    // takes a migration id alone; the gateway's whitelist (built-in registry, root key, tree
    // digest, continuity entry) decides whether it can succeed. Declining and retrying stay in
    // a terminal, and the general install/run-grant methods stay off the list (I7).
    assert!(is_method_allowed("migration.list"));
    assert!(is_method_allowed("migration.accept"));
    assert!(!is_method_allowed("migration.decline"));
    assert!(!is_method_allowed("migration.retry"));
    assert!(!is_method_allowed("extension.install"));
    assert!(!is_method_allowed("extension.approveRun"));
    // The accept awaits the owner's answer to the prompt it raises, so the 30 s bound would
    // double as the owner's think time (the `workflow.run` reasoning).
    assert!(is_no_timeout_method("migration.accept"));
    assert!(!is_no_timeout_method("migration.list"));
}
