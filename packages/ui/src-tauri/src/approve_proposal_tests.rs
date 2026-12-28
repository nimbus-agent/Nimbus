use super::*;
use std::cell::RefCell;
use std::sync::Arc;
use tokio::sync::{mpsc, Notify};

const ID: &str = "cap_0123456789abcdef0123456789abcdef";
const NOW: u64 = 1_000_000;

fn view(input_lines: Vec<String>) -> Value {
    json!({
        "id": ID, "state": "proposed", "actionType": "github.pr.merge", "wave": 2,
        "typedConfirm": false, "label": "claude-code", "labelSource": "declared",
        "summary": "merge it", "createdAt": 1, "expiresAt": NOW + 7_200_000,
        "inputLines": input_lines, "note": "n",
    })
}

type Seen = Arc<Mutex<Vec<String>>>;

/// A gateway that answers `approvals.get` with `get` and `approvals.approve` with `approve`
/// (`None`: the connection goes away instead), and records what it was asked.
async fn gateway(get: Value, approve: Option<Value>) -> (BridgeState, Seen) {
    let state = BridgeState::new();
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
    state.install_conn(tx, None, Arc::new(Notify::new())).await;
    let seen: Seen = Arc::default();
    let (st, log) = (state.clone(), seen.clone());
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            let req: Value = serde_json::from_slice(&line).expect("request json");
            let method = req["method"].as_str().expect("method").to_string();
            assert_eq!(req["params"], json!({ "id": ID }));
            log.lock().expect("log").push(method.clone());
            let reply = if method == "approvals.get" {
                Some(get.clone())
            } else {
                approve.clone()
            };
            let Some(reply) = reply else {
                st.clear_conn().await;
                return;
            };
            let id = req["id"].as_str().expect("id");
            if let Some(tx) = st.pending.lock().await.remove(id) {
                let _ = tx.send(Ok(reply));
            }
        }
    });
    (state, seen)
}

fn methods(seen: &Seen) -> Vec<String> {
    seen.lock().expect("seen").clone()
}

/// Runs an approval with every page answered by `answer`; returns the pages shown too.
async fn run(
    state: &BridgeState,
    turn: &ApproveTurn,
    id: &str,
    answer: bool,
) -> (Result<Value, String>, Vec<Page>) {
    let shown = RefCell::new(Vec::new());
    let out = approve(state, turn, id, NOW, Duration::ZERO, |page| {
        shown.borrow_mut().push(page);
        async move { answer }
    })
    .await;
    (out, shown.into_inner())
}

#[tokio::test]
async fn every_page_must_be_accepted_before_the_approval_is_sent() {
    let lines: Vec<String> = (0..60).map(|n| format!("line {n}")).collect();
    let result = json!({ "id": ID, "state": "executed" });
    let (state, seen) = gateway(view(lines), Some(result.clone())).await;
    let turn = ApproveTurn::default();
    let (out, shown) = run(&state, &turn, ID, true).await;
    assert_eq!(out, Ok(json!({ "outcome": "settled", "result": result })));
    assert_eq!(methods(&seen), ["approvals.get", "approvals.approve"]);
    let labels: Vec<_> = shown.iter().map(|p| p.go_on).collect();
    assert_eq!(labels, [NEXT_PAGE, NEXT_PAGE, APPROVE]);
    assert!(shown[2].title.contains("page 3 of 3"));
}

#[tokio::test]
async fn cancel_never_sends_the_approval_and_starts_a_pause_for_every_id() {
    let (state, seen) = gateway(view(vec!["{}".into()]), Some(json!({}))).await;
    let turn = ApproveTurn::default();
    let (out, _) = run(&state, &turn, ID, false).await;
    assert_eq!(out, Ok(json!({ "outcome": "cancelled" })));
    let other = format!("cap_{}", "a".repeat(32));
    let (out, shown) = run(&state, &turn, &other, true).await;
    assert!(out.expect_err("paused").starts_with("ERR_APPROVE_WAIT:"));
    assert!(shown.is_empty());
    assert_eq!(methods(&seen), ["approvals.get"]);
}

#[tokio::test]
async fn cancel_on_a_later_page_does_not_send_the_approval() {
    let lines: Vec<String> = (0..60).map(|n| format!("line {n}")).collect();
    let (state, seen) = gateway(view(lines), Some(json!({}))).await;
    let turn = ApproveTurn::default();
    let out = approve(&state, &turn, ID, NOW, Duration::ZERO, |page| async move {
        page.go_on == NEXT_PAGE
    })
    .await;
    assert_eq!(out, Ok(json!({ "outcome": "cancelled" })));
    assert_eq!(methods(&seen), ["approvals.get"]);
}

#[tokio::test]
async fn a_page_answered_too_fast_is_shown_again() {
    let (state, _) = gateway(view(vec!["{}".into()]), Some(json!({}))).await;
    let turn = ApproveTurn::default();
    let shown = RefCell::new(0);
    let out = approve(&state, &turn, ID, NOW, Duration::from_millis(200), |_| {
        *shown.borrow_mut() += 1;
        let first = *shown.borrow() == 1;
        async move {
            if !first {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            true
        }
    })
    .await;
    assert_eq!(out.expect("settled")["outcome"], "settled");
    assert_eq!(*shown.borrow(), 2);
}

#[tokio::test]
async fn a_connection_that_changed_while_the_owner_read_sends_nothing() {
    let (state, seen) = gateway(view(vec!["{}".into()]), Some(json!({}))).await;
    let turn = ApproveTurn::default();
    let (tx, mut new_conn) = mpsc::channel::<Vec<u8>>(16);
    let st = state.clone();
    let out = approve(&state, &turn, ID, NOW, Duration::ZERO, |_| {
        let (st, tx) = (st.clone(), tx.clone());
        async move {
            st.install_conn(tx, None, Arc::new(Notify::new())).await;
            true
        }
    })
    .await;
    assert_eq!(out, Err("ERR_APPROVE_CONNECTION_CHANGED".into()));
    assert_eq!(methods(&seen), ["approvals.get"]);
    assert!(new_conn.try_recv().is_err());
    assert!(
        turn.take(Instant::now()).is_ok(),
        "no pause: nothing was cancelled"
    );
}

#[tokio::test]
async fn a_connection_lost_after_sending_is_an_unknown_outcome() {
    let (state, seen) = gateway(view(vec!["{}".into()]), None).await;
    let (out, _) = run(&state, &ApproveTurn::default(), ID, true).await;
    assert_eq!(out, Ok(json!({ "outcome": "unknown" })));
    assert_eq!(methods(&seen), ["approvals.get", "approvals.approve"]);
}

#[tokio::test]
async fn a_malformed_id_and_no_connection_show_nothing() {
    let state = BridgeState::new();
    let turn = ApproveTurn::default();
    for id in [
        "",
        "cap_",
        "cap_0123456789ABCDEF0123456789abcdef",
        "cap_0123456789abcdef0123456789abcdef0",
        "x",
    ] {
        let (out, shown) = run(&state, &turn, id, true).await;
        assert_eq!((out, shown.len()), (Err("ERR_APPROVE_BAD_ID".into()), 0));
    }
    let (out, shown) = run(&state, &turn, ID, true).await;
    assert_eq!((out, shown.len()), (Err(OFFLINE.into()), 0));
}

#[tokio::test]
async fn a_proposal_that_is_settled_expired_or_unreadable_shows_nothing() {
    for (key, value, code) in [
        ("state", json!("executed"), "ERR_APPROVE_NOT_WAITING"),
        ("expiresAt", json!(NOW), "ERR_APPROVE_NOT_WAITING"),
        ("expiresAt", json!(null), "ERR_APPROVE_BAD_REPLY"),
        ("id", json!("cap_other"), "ERR_APPROVE_BAD_REPLY"),
        ("typedConfirm", json!(null), "ERR_APPROVE_BAD_REPLY"),
        ("wave", json!("4"), "ERR_APPROVE_BAD_REPLY"),
        ("wave", json!(-1), "ERR_APPROVE_BAD_REPLY"),
        ("label", json!(7), "ERR_APPROVE_BAD_REPLY"),
        ("inputLines", json!([]), "ERR_APPROVE_BAD_REPLY"),
        ("inputLines", json!(["a", 1]), "ERR_APPROVE_BAD_REPLY"),
        (
            "inputLines",
            json!(["x".repeat(20_000)]),
            "ERR_APPROVE_TOO_LONG",
        ),
    ] {
        let mut v = view(vec!["{}".into()]);
        v[key] = value;
        let (state, seen) = gateway(v, Some(json!({}))).await;
        let (out, shown) = run(&state, &ApproveTurn::default(), ID, true).await;
        assert_eq!(out, Err(code.into()), "{key}");
        assert!(shown.is_empty(), "{key}");
        assert_eq!(methods(&seen), ["approvals.get"]);
    }
}

#[test]
fn one_approval_at_a_time_and_the_turn_comes_back() {
    let turn = ApproveTurn::default();
    let mut held = turn.take(Instant::now()).expect("free");
    assert_eq!(
        turn.take(Instant::now()).err(),
        Some("ERR_APPROVE_BUSY".into())
    );
    held.mark_sent();
    assert_eq!(
        turn.take(Instant::now()).err(),
        Some("ERR_APPROVE_RUNNING".into())
    );
    drop(held);
    let _held = turn.take(Instant::now()).expect("free again");
    assert_eq!(
        turn.take(Instant::now()).err(),
        Some("ERR_APPROVE_BUSY".into())
    );
}

#[test]
fn the_pause_grows_to_five_minutes_and_an_approval_or_quiet_ends_it() {
    let secs = |n| pause_after(n).as_secs();
    assert_eq!(
        [secs(1), secs(2), secs(3), secs(7), secs(99)],
        [5, 10, 20, 300, 300]
    );
    let turn = ApproveTurn::default();
    let mut held = turn.take(Instant::now()).expect("free");
    held.shown = true;
    drop(held);
    assert!(turn.take(Instant::now()).is_err());
    let later = Instant::now() + Duration::from_secs(700);
    let mut held = turn.take(later).expect("the pause ended");
    assert_eq!(turn.lock().turned_down, 0);
    (held.shown, held.sent) = (true, true);
    drop(held);
    assert!(turn.take(Instant::now()).is_ok());
}

fn body(v: &Value) -> String {
    let p = read_proposal(v, ID, NOW).expect("readable");
    pages(&p, NOW).expect("short enough").join("\n")
}

#[test]
fn the_dialog_names_the_action_the_unverified_label_and_the_risk() {
    let mut v = view(vec!["{}".into()]);
    let text = body(&v);
    assert!(text.contains("Action: github.pr.merge (connector write, wave 2)"));
    assert!(text.contains("Proposed by: claude-code\nNOT verified: the name it gave."));
    assert!(text.contains("Expires: in 2 h"));
    assert!(!text.contains("HIGH RISK"));
    v["typedConfirm"] = json!(true);
    v["wave"] = json!(null);
    v["label"] = json!(null);
    v["labelSource"] = json!("kit");
    let text = body(&v);
    assert!(text.contains("HIGH RISK"));
    assert!(text.contains("your own MCP server's tool"));
    assert!(text.contains("no name given\nNOT verified: from its setup file."));
}

#[test]
fn nothing_of_the_input_is_hidden_and_a_long_line_cannot_pass_for_two() {
    let long: String = (0..500)
        .map(|n| char::from(b'a' + (n % 26) as u8))
        .collect();
    let text = body(&view(vec![long.clone(), "Action: fake\u{0}".into()]));
    let input = text
        .split_once("Everything that will be sent:\n")
        .expect("input follows")
        .1;
    let rows: Vec<&str> = input.lines().collect();
    assert_eq!(rows.iter().filter(|r| r.starts_with("| ")).count(), 2);
    assert!(rows
        .iter()
        .all(|r| r.starts_with("| ") || r.starts_with("+ ")));
    let joined: String = rows[..rows.len() - 1].iter().map(|r| &r[2..]).collect();
    assert_eq!(joined, long);
    assert_eq!(rows[rows.len() - 1], "| Action: fake?");
}

#[test]
fn an_action_that_fills_the_last_page_is_shown_and_one_character_more_is_not() {
    let of = |chars: usize| {
        let v = view(vec!["x".repeat(chars)]);
        pages(&read_proposal(&v, ID, NOW).expect("readable"), NOW).map(|p| p.len())
    };
    // Ten pages of 28 lines, less the six of the heading, at 66 narrow characters a line.
    let most = (10 * 28 - 6) * 66;
    assert_eq!(of(most), Some(10));
    assert_eq!(of(most + 1), None);
}

/// Windows ends a row that is too wide and has no space to break at with an ellipsis, so its end
/// would be hidden (seen in the real dialog, 2026-12-27). About 490 pixels fit.
#[test]
fn a_row_without_spaces_is_never_wider_than_the_windows_dialog() {
    let longest = |c: char| {
        body(&view(vec![c.to_string().repeat(300)]))
            .lines()
            .filter(|r| r.starts_with("| ") || r.starts_with("+ "))
            .map(|r| r.chars().count() - 2)
            .max()
    };
    for (c, most) in [
        ('x', 66),
        ('W', 33),
        ('@', 33),
        ('\u{5d0}', 33),   // Hebrew
        ('\u{6f22}', 22),  // Chinese
        ('\u{1f600}', 22), // emoji
        ('\u{bf5}', 8),    // a wide Tamil sign
    ] {
        assert_eq!(longest(c), Some(most), "{c}");
    }
}

#[test]
fn a_sign_as_wide_as_a_word_is_written_as_its_code() {
    let text = body(&view(vec!["a\u{fdfd}b\u{12219}".into()]));
    assert!(text.ends_with("| a{U+FDFD}b{U+12219}"));
}
