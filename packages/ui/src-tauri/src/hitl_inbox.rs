//! The shell's record of the approvals the gateway asked for and the owner has not answered yet.
//! Moved out of `gateway_bridge.rs`, which is past the 500-line cap (Phase 9 slice 5b).

use std::sync::Mutex as StdMutex;

use tauri::{AppHandle, State, WebviewWindow};

use crate::gateway_bridge::PendingHitl;

/// The approvals still waiting, for a window that opens after they were announced (the popup).
#[tauri::command]
pub async fn get_pending_hitl(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, HitlInbox>,
) -> Result<Vec<PendingHitl>, String> {
    let mut pending = state.snapshot();
    // Phase 9 slice 5c-2: the S5 benchmark's synthetic request, only under NIMBUS_BENCH=1 and to
    // the popup alone; first, so it is the request the popup shows and measures.
    if let Some(synthetic) = crate::bench_marks::synthetic_for(&app, window.label()) {
        pending.insert(0, synthetic);
    }
    Ok(pending)
}

pub struct HitlInbox {
    list: StdMutex<Vec<PendingHitl>>,
}

impl HitlInbox {
    pub fn new() -> Self {
        Self {
            list: StdMutex::new(Vec::new()),
        }
    }
    pub fn push_dedup(&self, r: PendingHitl) -> bool {
        let mut g = self.list.lock().expect("lock poisoned");
        if g.iter().any(|x| x.request_id == r.request_id) {
            return false;
        }
        g.push(r);
        true
    }
    /// True when the request was still here.
    pub fn remove(&self, request_id: &str) -> bool {
        let mut g = self.list.lock().expect("lock poisoned");
        let before = g.len();
        g.retain(|x| x.request_id != request_id);
        g.len() != before
    }
    pub fn snapshot(&self) -> Vec<PendingHitl> {
        self.list.lock().expect("lock poisoned").clone()
    }
    pub fn is_empty(&self) -> bool {
        self.list.lock().expect("lock poisoned").is_empty()
    }
    /// Empties the inbox and returns the request ids it held. The gateway rejects a connection's
    /// pending approvals when it disconnects, so none of them can still be answered.
    pub fn drain_ids(&self) -> Vec<String> {
        let mut g = self.list.lock().expect("lock poisoned");
        g.drain(..).map(|x| x.request_id).collect()
    }
}

impl Default for HitlInbox {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(id: &str) -> PendingHitl {
        PendingHitl {
            request_id: id.into(),
            prompt: "p".into(),
            details: None,
            received_at_ms: 0,
            action_type: None,
            confirm_text: None,
        }
    }

    #[test]
    fn drain_returns_every_id_and_empties_the_inbox() {
        let inbox = HitlInbox::new();
        assert!(inbox.is_empty());
        assert!(inbox.push_dedup(req("a")));
        assert!(!inbox.push_dedup(req("a")));
        assert!(inbox.push_dedup(req("b")));
        assert!(!inbox.is_empty());
        assert_eq!(inbox.drain_ids(), vec!["a".to_string(), "b".to_string()]);
        assert!(inbox.is_empty());
        assert_eq!(inbox.drain_ids(), Vec::<String>::new());
    }

    #[test]
    fn remove_takes_only_the_answered_request() {
        let inbox = HitlInbox::new();
        inbox.push_dedup(req("a"));
        inbox.push_dedup(req("b"));
        assert!(inbox.remove("a"));
        assert!(!inbox.remove("a"));
        assert_eq!(inbox.drain_ids(), vec!["b".to_string()]);
    }
}
