//! The shell's record of the approvals the gateway asked for and the owner has not answered yet.
//! Moved out of `gateway_bridge.rs`, which is past the 500-line cap (Phase 9 slice 5b).

use std::sync::Mutex as StdMutex;

use crate::gateway_bridge::PendingHitl;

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
    pub fn remove(&self, request_id: &str) {
        let mut g = self.list.lock().expect("lock poisoned");
        g.retain(|x| x.request_id != request_id);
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
