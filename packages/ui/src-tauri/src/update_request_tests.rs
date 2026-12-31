use super::*;

const NOW: u64 = 1_800_000_000_000;
const ID: &str = "0123456789abcdef0123456789abcdef";

/// A folder of its own, removed when the test ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let n = SEQUENCE.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "nimbus-update-request-{name}-{}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("scratch folder");
        Self(dir)
    }

    fn put(&self, name: &str, text: &str) -> PathBuf {
        let path = self.0.join(name);
        std::fs::write(&path, text).expect("written");
        path
    }

    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.0)
            .expect("listed")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn request(id: &str, version: &str, at: u64) -> String {
    format!(r#"{{"id":"{id}","version":"{version}","requestedAt":{at}}}"#)
}

fn refusal(text: &str) -> String {
    match read_request(text, NOW) {
        Claim::Refused { id, reason } => {
            assert_eq!(id, ID);
            reason
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_fresh_request_is_followed() {
    assert_eq!(
        read_request(&request(ID, "12.31.0", NOW - 1000), NOW),
        Claim::Valid(UpdateRequest {
            id: ID.into(),
            version: "12.31.0".into(),
            requested_at: NOW - 1000,
        })
    );
}

#[test]
fn a_request_is_refused_by_age_and_version() {
    assert!(refusal(&request(ID, "12.31.0", NOW - MAX_AGE_MS - 1)).contains("too old"));
    assert!(refusal(&request(ID, "12.31.0", NOW + FUTURE_TOLERANCE_MS + 1)).contains("future"));
    assert!(matches!(
        read_request(&request(ID, "12.31.0", NOW + FUTURE_TOLERANCE_MS), NOW),
        Claim::Valid(_)
    ));
    for version in ["", "12.31", "v12.31.0", "12.31.0-rc.1", "012.31.0", "../x"] {
        assert!(refusal(&request(ID, version, NOW)).contains("not a release version"));
    }
}

#[test]
fn anything_that_is_not_a_request_is_ignored() {
    let long = "a".repeat(33);
    for text in [
        "",
        "{}",
        "[]",
        &request("../../etc/passwd", "12.31.0", NOW),
        &request(&ID.to_uppercase(), "12.31.0", NOW),
        &request(&long, "12.31.0", NOW),
        // A field that is not known, such as a URL, is never silently accepted.
        &format!(r#"{{"id":"{ID}","version":"12.31.0","requestedAt":{NOW},"url":"https://x"}}"#),
    ] {
        assert!(
            matches!(read_request(text, NOW), Claim::Unreadable(_)),
            "{text}"
        );
    }
}

#[test]
fn a_request_is_claimed_once_and_leaves_no_file() {
    let dir = Scratch::new("once");
    dir.put(REQUEST_FILE, &request(ID, "12.31.0", NOW));
    assert!(matches!(claim(&dir.0, NOW), Some(Claim::Valid(_))));
    assert_eq!(claim(&dir.0, NOW), None);
    assert!(dir.names().is_empty());
}

#[test]
fn two_claims_at_once_have_one_winner() {
    let dir = Scratch::new("race");
    for _ in 0..20 {
        dir.put(REQUEST_FILE, &request(ID, "12.31.0", NOW));
        let wins = std::thread::scope(|s| {
            let all: Vec<_> = (0..4)
                .map(|_| s.spawn(|| claim(&dir.0, NOW).is_some()))
                .collect();
            all.into_iter()
                .map(|h| h.join().expect("joined"))
                .filter(|won| *won)
                .count()
        });
        assert_eq!(wins, 1);
    }
}

#[test]
fn a_large_file_is_not_read() {
    let dir = Scratch::new("large");
    dir.put(REQUEST_FILE, &" ".repeat(5000));
    assert_eq!(
        claim(&dir.0, NOW),
        Some(Claim::Unreadable("the request is too large".into()))
    );
    assert!(dir.names().is_empty());
}

#[cfg(unix)]
#[test]
fn a_symlink_is_not_followed() {
    let dir = Scratch::new("symlink");
    let real = dir.put("elsewhere.json", &request(ID, "12.31.0", NOW));
    std::os::unix::fs::symlink(&real, dir.0.join(REQUEST_FILE)).expect("linked");
    assert_eq!(
        claim(&dir.0, NOW),
        Some(Claim::Unreadable("the request is not a plain file".into()))
    );
    assert_eq!(dir.names(), ["elsewhere.json"]);
}

fn progress(phase: Phase) -> Progress {
    Progress {
        id: ID.into(),
        phase,
        percent: (phase == Phase::Downloading).then_some(42),
        error: None,
        at: NOW,
    }
}

#[test]
fn progress_is_written_whole_and_replaced() {
    let dir = Scratch::new("progress");
    write_progress(&dir.0, &progress(Phase::Accepted)).expect("first");
    write_progress(&dir.0, &progress(Phase::Downloading)).expect("second");
    let name = format!("update-progress.{ID}.json");
    assert_eq!(dir.names(), std::slice::from_ref(&name));
    assert_eq!(
        std::fs::read_to_string(dir.0.join(name)).expect("read"),
        format!(r#"{{"id":"{ID}","phase":"downloading","percent":42,"at":{NOW}}}"#)
    );
}

#[cfg(unix)]
#[test]
fn progress_is_readable_by_its_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = Scratch::new("mode");
    write_progress(&dir.0, &progress(Phase::Accepted)).expect("written");
    let mode = std::fs::metadata(progress_path(&dir.0, ID))
        .expect("there")
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[test]
fn a_busy_target_is_retried_and_another_error_is_not() {
    let busy = || std::io::Error::from(ErrorKind::PermissionDenied);
    let mut calls = 0;
    let done = retry_while_busy(5, Duration::ZERO, || {
        calls += 1;
        if calls < 3 {
            Err(busy())
        } else {
            Ok(())
        }
    });
    assert!(done.is_ok());
    assert_eq!(calls, 3);

    calls = 0;
    assert!(retry_while_busy(4, Duration::ZERO, || {
        calls += 1;
        Err(std::io::Error::from_raw_os_error(SHARING_VIOLATION))
    })
    .is_err());
    assert_eq!(calls, 4);

    calls = 0;
    assert!(retry_while_busy(4, Duration::ZERO, || {
        calls += 1;
        Err(std::io::Error::from(ErrorKind::NotFound))
    })
    .is_err());
    assert_eq!(calls, 1);
}

#[test]
fn only_old_files_of_this_module_are_cleaned_up() {
    let dir = Scratch::new("clean");
    let names = [
        "gateway.json",
        "update-progress.1.2.tmp",
        "update-progress.abc.json",
        "update-request.1.2.claimed",
        "update-request.json",
        "update-state.json",
    ];
    for name in names {
        dir.put(name, "{}");
    }
    remove_leftovers(&dir.0, SystemTime::now());
    assert_eq!(dir.names(), names);
    remove_leftovers(&dir.0, SystemTime::now() + LEFTOVER_AGE * 2);
    assert_eq!(
        dir.names(),
        ["gateway.json", "update-request.json", "update-state.json"]
    );
}

#[test]
fn errors_are_kept_short() {
    assert_eq!(bounded_error(&"é".repeat(900)).chars().count(), 500);
}
