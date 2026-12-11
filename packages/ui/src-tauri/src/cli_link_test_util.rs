//! Helpers shared by the `cli_link` test modules.

use std::path::PathBuf;

pub fn p(s: &str) -> PathBuf {
    PathBuf::from(s)
}

/// A unique temp dir, removed on drop. Never the real HOME.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(tag: &str) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let d =
            std::env::temp_dir().join(format!("nimbus-cli-link-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&d).expect("io");
        Self(d)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
