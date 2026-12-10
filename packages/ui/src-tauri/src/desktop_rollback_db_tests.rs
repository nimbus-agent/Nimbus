use super::*;
use flate2::write::GzEncoder;
use flate2::Compression;

const NAME: &str = "pre-migration-115-1765400000000-0a1b2c3d-1111-2222-3333-444455556666.db.gz";

struct Dir(PathBuf);

impl Dir {
    fn new(tag: &str) -> Self {
        let p = std::env::temp_dir().join(format!(
            "nimbus-rollback-db-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&p).expect("temp dir");
        Dir(p)
    }
    fn write(&self, name: &str, body: &[u8]) {
        fs::write(self.0.join(name), body).expect("write");
    }
    fn read(&self, name: &str) -> Option<Vec<u8>> {
        fs::read(self.0.join(name)).ok()
    }
    fn backup(&self, name: &str, body: &[u8]) {
        fs::create_dir_all(self.0.join("backups")).expect("backups");
        let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(body).expect("gz");
        fs::write(self.0.join("backups").join(name), enc.finish().expect("gz")).expect("write");
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn newer_index(d: &Dir) {
    d.write("nimbus.db", b"newer");
    d.write("nimbus.db-wal", b"newer-wal");
    d.write("nimbus.db-journal", b"newer-journal");
    d.write("nimbus.db-shm", b"shm");
}

#[test]
fn move_aside_keeps_the_index_wal_and_journal_and_drops_only_the_shm() {
    let d = Dir::new("aside");
    newer_index(&d);
    move_aside(&d.0, "rollback-12.5.0-1").expect("moves");
    for gone in [
        "nimbus.db",
        "nimbus.db-wal",
        "nimbus.db-journal",
        "nimbus.db-shm",
    ] {
        assert!(d.read(gone).is_none(), "{gone} still in place");
    }
    let aside = d.0.join("rollback-12.5.0-1");
    assert_eq!(
        fs::read(aside.join("nimbus.db")).ok(),
        Some(b"newer".to_vec())
    );
    assert_eq!(
        fs::read(aside.join("nimbus.db-wal")).ok(),
        Some(b"newer-wal".to_vec())
    );
    assert_eq!(
        fs::read(aside.join("nimbus.db-journal")).ok(),
        Some(b"newer-journal".to_vec())
    );
}

#[test]
fn move_aside_refuses_an_existing_folder_and_moves_nothing() {
    let d = Dir::new("exists");
    newer_index(&d);
    fs::create_dir(d.0.join("rollback-x")).expect("dir");
    assert!(move_aside(&d.0, "rollback-x").is_err());
    assert_eq!(d.read("nimbus.db"), Some(b"newer".to_vec()));
}

#[test]
fn move_aside_puts_everything_back_when_the_shm_cannot_go() {
    let d = Dir::new("shm");
    newer_index(&d);
    // A folder where the -shm file should be: removing it as a file fails.
    fs::remove_file(d.0.join("nimbus.db-shm")).expect("rm");
    fs::create_dir(d.0.join("nimbus.db-shm")).expect("dir");
    let e = move_aside(&d.0, "aside").expect_err("refused");
    assert!(e.contains("nimbus.db-shm"), "{e}");
    assert_eq!(d.read("nimbus.db"), Some(b"newer".to_vec()));
    assert!(d.read("nimbus.db-wal").is_some());
    assert!(!d.0.join("aside").exists());
}

#[test]
fn an_index_a_gateway_opened_after_the_move_is_seen() {
    let d = Dir::new("opened");
    newer_index(&d);
    move_aside(&d.0, "aside").expect("moves");
    d.backup(NAME, b"older");
    restore_backup(&d.0, NAME).expect("restores");
    assert!(!index_opened_since_move(&d.0));
    d.write("nimbus.db-wal", b"");
    assert!(index_opened_since_move(&d.0));
}

#[test]
fn restore_puts_the_decompressed_backup_in_place() {
    let d = Dir::new("restore");
    newer_index(&d);
    d.backup(NAME, b"older index bytes");
    move_aside(&d.0, "aside").expect("moves");
    restore_backup(&d.0, NAME).expect("restores");
    assert_eq!(d.read("nimbus.db"), Some(b"older index bytes".to_vec()));
    assert!(d.read("nimbus.db-wal").is_none());
    assert!(d.read(RESTORE_TMP).is_none());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(d.0.join("nimbus.db"))
            .expect("meta")
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "restored index must be owner-only");
    }
}

#[test]
fn restore_refuses_a_missing_foreign_or_corrupt_backup_and_leaves_no_temp_file() {
    let d = Dir::new("refuse");
    assert!(restore_backup(&d.0, NAME).is_err(), "no backups folder");
    d.backup("other.db.gz", b"x");
    assert!(restore_backup(&d.0, "other.db.gz")
        .expect_err("refused")
        .contains("not a Nimbus backup"));
    assert!(restore_backup(&d.0, "../nimbus.db").is_err());
    assert!(restore_backup(&d.0, NAME)
        .expect_err("refused")
        .contains("removed"));
    fs::write(d.0.join("backups").join(NAME), b"not gzip").expect("write");
    assert!(restore_backup(&d.0, NAME)
        .expect_err("refused")
        .contains("decompress"));
    assert!(d.read(RESTORE_TMP).is_none());
    assert!(d.read("nimbus.db").is_none());
}

#[cfg(unix)]
#[test]
fn a_backup_that_is_a_symlink_is_refused() {
    let d = Dir::new("symlink");
    d.backup("pre-migration-1-1-aa.db.gz", b"real");
    std::os::unix::fs::symlink(
        d.0.join("backups").join("pre-migration-1-1-aa.db.gz"),
        d.0.join("backups").join(NAME),
    )
    .expect("symlink");
    assert_eq!(
        check_backup(&d.0, NAME),
        BackupCheck::Unusable("it is not a plain file".into())
    );
}

#[test]
fn put_back_undoes_a_restore_exactly() {
    let d = Dir::new("putback");
    newer_index(&d);
    d.backup(NAME, b"older");
    move_aside(&d.0, "aside").expect("moves");
    restore_backup(&d.0, NAME).expect("restores");
    put_back(&d.0, "aside").expect("puts back");
    assert_eq!(d.read("nimbus.db"), Some(b"newer".to_vec()));
    assert_eq!(d.read("nimbus.db-wal"), Some(b"newer-wal".to_vec()));
    assert_eq!(d.read("nimbus.db-journal"), Some(b"newer-journal".to_vec()));
    assert!(d.read("nimbus.db-shm").is_none());
    assert!(!d.0.join("aside").exists());
}

#[test]
fn put_back_without_the_aside_folder_touches_nothing() {
    let d = Dir::new("noaside");
    d.write("nimbus.db", b"current");
    d.write("nimbus.db-wal", b"wal");
    assert_eq!(put_back(&d.0, "aside"), Ok(()));
    assert_eq!(d.read("nimbus.db"), Some(b"current".to_vec()));
    assert_eq!(d.read("nimbus.db-wal"), Some(b"wal".to_vec()));
    // A file where the folder should be is not ours to guess about.
    d.write("aside", b"x");
    assert!(put_back(&d.0, "aside").is_err());
    assert_eq!(d.read("nimbus.db"), Some(b"current".to_vec()));
}

#[test]
fn check_backup_reports_usable_only_for_a_plain_named_file() {
    let d = Dir::new("check");
    assert!(matches!(check_backup(&d.0, NAME), BackupCheck::Unusable(_)));
    d.backup(NAME, b"x");
    assert_eq!(check_backup(&d.0, NAME), BackupCheck::Usable);
}
