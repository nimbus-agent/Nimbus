//! The bridge itself: consent records, the `ui` declaration, the list's size and shape, the
//! no-timeout and broadcast lists.

use super::*;

#[test]
fn consent_request_keeps_the_action_type() {
    let params = json!({
        "requestId": "r1",
        "prompt": "p",
        "details": { "service": "drive" },
        "actionType": "data.delete"
    });
    let rec = pending_hitl_from_params(&params, 7).expect("parses");
    assert_eq!(rec.action_type.as_deref(), Some("data.delete"));
    assert_eq!(rec.request_id, "r1");
    assert_eq!(rec.received_at_ms, 7);
}

#[test]
fn consent_request_without_action_type_still_parses() {
    let params = json!({ "requestId": "r2", "prompt": "p" });
    let rec = pending_hitl_from_params(&params, 1).expect("older gateway still parses");
    assert!(rec.action_type.is_none());
    assert!(rec.details.is_none());
}

#[test]
fn consent_request_ignores_a_non_string_action_type() {
    let params = json!({ "requestId": "r3", "prompt": "p", "actionType": 5 });
    let rec = pending_hitl_from_params(&params, 1).expect("parses");
    assert!(rec.action_type.is_none());
}

#[test]
fn pending_hitl_without_action_type_deserializes() {
    let rec: PendingHitl = serde_json::from_value(json!({
        "request_id": "r4", "prompt": "p", "details": null, "received_at_ms": 3
    }))
    .expect("tolerates the field being absent");
    assert!(rec.action_type.is_none());
}

#[test]
fn pending_hitl_serializes_action_type_for_the_renderer() {
    let rec = pending_hitl_from_params(
        &json!({ "requestId": "r5", "prompt": "p", "actionType": "extension.migrate" }),
        1,
    )
    .expect("parses");
    let v = serde_json::to_value(&rec).expect("serializes");
    assert_eq!(v["action_type"], "extension.migrate");
}

#[test]
fn consent_request_keeps_the_confirm_text() {
    let params = json!({
        "requestId": "r6",
        "prompt": "p",
        "actionType": "github.pr.merge",
        "confirmText": "github/acme/api#42"
    });
    let rec = pending_hitl_from_params(&params, 1).expect("parses");
    assert_eq!(rec.confirm_text.as_deref(), Some("github/acme/api#42"));
    let v = serde_json::to_value(&rec).expect("serializes");
    assert_eq!(v["confirm_text"], "github/acme/api#42");
}

#[test]
fn consent_request_without_confirm_text_has_none() {
    let older = json!({ "requestId": "r7", "prompt": "p" });
    let rec = pending_hitl_from_params(&older, 1).expect("older gateway still parses");
    assert!(rec.confirm_text.is_none());
    let non_string = json!({ "requestId": "r8", "prompt": "p", "confirmText": 5 });
    assert!(pending_hitl_from_params(&non_string, 1)
        .expect("parses")
        .confirm_text
        .is_none());
    let empty = json!({ "requestId": "r9", "prompt": "p", "confirmText": "" });
    assert!(pending_hitl_from_params(&empty, 1)
        .expect("parses")
        .confirm_text
        .is_none());
    let rec: PendingHitl = serde_json::from_value(json!({
        "request_id": "r10", "prompt": "p", "details": null, "received_at_ms": 3
    }))
    .expect("tolerates the field being absent");
    assert!(rec.confirm_text.is_none());
}

#[test]
fn bridge_declares_the_ui_kind_and_the_renderer_cannot() {
    // The gateway records a connection's kind once, first declaration wins. The bridge sends
    // it before any renderer frame; the renderer itself cannot reach `session.declareKind`.
    let frame: Value =
        serde_json::from_slice(&declare_kind_frame()).expect("the frame is one JSON line");
    assert_eq!(frame["method"], "session.declareKind");
    assert_eq!(frame["params"]["kind"], "ui");
    assert!(declare_kind_frame().ends_with(b"\n"));
    assert!(!is_method_allowed("session.declareKind"));
}

#[tokio::test]
async fn declare_frame_is_queued_before_the_writer_is_shared() {
    // The share callback stands in for the earliest possible renderer call: it sends a frame
    // the moment it holds the sender. The declaration must still be first on the wire.
    let renderer_frame = b"renderer\n".to_vec();
    let sent = renderer_frame.clone();
    let mut rx = open_connection_writer(|tx| async move {
        tx.send(sent).await.expect("the channel is open");
    })
    .await;
    assert_eq!(rx.recv().await, Some(declare_kind_frame()));
    assert_eq!(rx.recv().await, Some(renderer_frame));
}

#[test]
fn allowlist_exact_size() {
    assert_eq!(ALLOWED_METHODS.len(), 139);
}

#[test]
fn allowlist_is_alphabetized() {
    let mut sorted: Vec<&&str> = ALLOWED_METHODS.iter().collect();
    sorted.sort();
    let actual: Vec<&&str> = ALLOWED_METHODS.iter().collect();
    assert_eq!(actual, sorted, "ALLOWED_METHODS must be alphabetized");
}

#[test]
fn allowlist_has_no_duplicates() {
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for m in ALLOWED_METHODS {
        assert!(seen.insert(m), "duplicate method in ALLOWED_METHODS: {m}");
    }
}

#[test]
fn allowlist_rejects_empty_and_unknown() {
    assert!(!is_method_allowed(""));
    assert!(!is_method_allowed("unknown.method"));
    // demo.seed (I41 clause 5) exists only on a demo-rooted gateway and has no renderer
    // consumer; it must never join ALLOWED_METHODS.
    assert!(!is_method_allowed("demo.seed"));
}

#[test]
fn no_timeout_methods_contains_each_expected_method() {
    assert!(is_no_timeout_method("connector.auth"));
    assert!(is_no_timeout_method("data.delete"));
    assert!(is_no_timeout_method("data.export"));
    assert!(is_no_timeout_method("identity.login"));
    assert!(is_no_timeout_method("llm.pullModel"));
    assert!(is_no_timeout_method("migration.accept"));
    assert!(is_no_timeout_method("pack.install"));
    assert!(is_no_timeout_method("workflow.run"));
    assert!(!is_no_timeout_method("profile.list"));
    assert!(!is_no_timeout_method("audit.list"));
}

#[test]
fn no_timeout_methods_exact_size() {
    assert_eq!(NO_TIMEOUT_METHODS.len(), 8);
}

#[test]
fn no_timeout_methods_are_subset_of_allowlist() {
    for m in NO_TIMEOUT_METHODS {
        assert!(
            is_method_allowed(m),
            "{m} is in NO_TIMEOUT_METHODS but not in ALLOWED_METHODS"
        );
    }
}

#[test]
fn profile_switched_is_classified_for_global_rebroadcast() {
    assert!(is_global_broadcast_method("profile.switched"));
    assert!(!is_global_broadcast_method("consent.request"));
    assert!(!is_global_broadcast_method("connector.healthChanged"));
}

#[test]
fn global_broadcast_methods_exact_size() {
    assert_eq!(GLOBAL_BROADCAST_METHODS.len(), 1);
}
