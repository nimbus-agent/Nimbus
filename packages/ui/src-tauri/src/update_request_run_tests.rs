use super::*;

const ID: &str = "0123456789abcdef0123456789abcdef";

fn read(dir: &std::path::Path) -> serde_json::Value {
    let text = std::fs::read_to_string(crate::update_request::progress_path(dir, ID));
    serde_json::from_str(&text.expect("a progress file")).expect("JSON")
}

#[test]
fn only_the_version_the_owner_agreed_to_is_installed() {
    assert_eq!(offer_refusal("12.31.0", Some("12.31.0")), None);
    let other = offer_refusal("12.31.0", Some("12.32.0")).expect("refused");
    assert!(other.contains("12.32.0") && other.contains("again"));
    assert_eq!(offer_refusal("12.31.0", None).as_deref(), Some(NO_OFFER));
}

#[test]
fn the_terminal_sees_each_phase_and_nothing_after_the_last() {
    let dir = std::env::temp_dir().join(format!("nimbus-update-reporter-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("folder");
    let r = Reporter::new(dir.clone(), ID.into());
    assert_eq!(read(&dir)["phase"], "accepted");
    r.downloading(Some(42));
    r.beat();
    assert_eq!(read(&dir)["phase"], "downloading");
    assert_eq!(read(&dir)["percent"], 42);
    r.installing();
    assert_eq!(read(&dir)["phase"], "installing");
    assert_eq!(read(&dir).get("percent"), None);
    r.failed("disk full");
    r.beat();
    r.installed();
    let last = read(&dir);
    assert_eq!(last["phase"], "failed");
    assert_eq!(last["error"], "disk full");
    let _ = std::fs::remove_dir_all(&dir);
}
