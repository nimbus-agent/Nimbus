//! Phase 9 slice 4c-2b: the index files a rollback moves. Only ever called with the gateway
//! stopped. Nothing is deleted but SQLite's `-shm` (an index rebuilt from the database and its
//! WAL): the newer index, its WAL and any hot journal move to an `aside` folder in the data
//! directory, and come back if the rollback does not happen.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use flate2::read::GzDecoder;

use crate::desktop_rollback::{valid_backup_name, BackupCheck};

pub const DB_FILE: &str = "nimbus.db";
/// Moved aside and back, in this order. A WAL holds committed transactions not yet in the
/// database file, and a hot journal undoes a half-written one: neither may be lost or left beside
/// a different database.
const MOVED: [&str; 3] = ["nimbus.db", "nimbus.db-wal", "nimbus.db-journal"];
const SHM: &str = "nimbus.db-shm";
const RESTORE_TMP: &str = "nimbus.db.rollback-tmp";
/// A restored index larger than this is refused: the backup was tampered with or is not ours.
pub const MAX_RESTORED_BYTES: u64 = 200 * 1024 * 1024 * 1024;

fn is_plain_file(p: &Path) -> io::Result<bool> {
    let m = fs::symlink_metadata(p)?;
    Ok(m.file_type().is_file())
}

fn is_plain_dir(p: &Path) -> bool {
    fs::symlink_metadata(p)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
}

/// The backup's path, refused unless it is a plain file with our name directly in a plain
/// `<dataDir>/backups` folder.
fn backup_path(data_dir: &Path, name: &str) -> Result<PathBuf, String> {
    if !valid_backup_name(name) {
        return Err("its name is not a Nimbus backup".into());
    }
    let dir = data_dir.join("backups");
    if !is_plain_dir(&dir) {
        return Err("the backups folder is missing or is a link".into());
    }
    let path = dir.join(name);
    match is_plain_file(&path) {
        Ok(true) => Ok(path),
        Ok(false) => Err("it is not a plain file".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            Err("it has been removed (backups older than 30 days are pruned)".into())
        }
        Err(e) => Err(format!("it cannot be read: {e}")),
    }
}

pub fn check_backup(data_dir: &Path, name: &str) -> BackupCheck {
    match backup_path(data_dir, name) {
        Ok(_) => BackupCheck::Usable,
        Err(why) => BackupCheck::Unusable(why),
    }
}

fn owner_only_dir(p: &Path) -> io::Result<()> {
    fs::create_dir(p)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(p, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn remove_if_present(p: &Path) -> io::Result<()> {
    match fs::remove_file(p) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Moves the index, its WAL and any journal into `<dataDir>/<aside>` and drops the `-shm`. On any
/// failure (a rename, or the `-shm` delete) it puts back what it moved; when even that fails, the
/// error names the folder holding the index.
pub fn move_aside(data_dir: &Path, aside: &str) -> Result<(), String> {
    let dir = data_dir.join(aside);
    owner_only_dir(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let mut moved: Vec<&str> = Vec::new();
    let mut failure = None;
    for name in MOVED {
        let from = data_dir.join(name);
        if fs::symlink_metadata(&from).is_err() {
            continue;
        }
        if let Err(e) = fs::rename(&from, dir.join(name)) {
            failure = Some(format!("cannot move {name} aside: {e}"));
            break;
        }
        moved.push(name);
    }
    if failure.is_none() {
        match remove_if_present(&data_dir.join(SHM)) {
            Ok(()) => return Ok(()),
            Err(e) => failure = Some(format!("cannot remove {SHM}: {e}")),
        }
    }
    let failure = failure.unwrap_or_default();
    let mut stuck = Vec::new();
    for back in moved.iter().rev() {
        if fs::rename(dir.join(back), data_dir.join(back)).is_err() {
            stuck.push(*back);
        }
    }
    if stuck.is_empty() {
        let _ = fs::remove_dir(&dir);
        Err(failure)
    } else {
        Err(format!(
            "{failure}; {} could not be put back: it is in the {aside} folder",
            stuck.join(", ")
        ))
    }
}

/// Decompresses the backup beside the index (owner-only, flushed), then renames it into place.
pub fn restore_backup(data_dir: &Path, name: &str) -> Result<(), String> {
    let src = backup_path(data_dir, name)?;
    let tmp = data_dir.join(RESTORE_TMP);
    let result = (|| -> Result<(), String> {
        let _ = fs::remove_file(&tmp);
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut out = opts
            .open(&tmp)
            .map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
        let input = File::open(&src).map_err(|e| format!("cannot open the backup: {e}"))?;
        let mut limited = GzDecoder::new(input).take(MAX_RESTORED_BYTES + 1);
        let n = io::copy(&mut limited, &mut out)
            .map_err(|e| format!("cannot decompress the backup: {e}"))?;
        if n > MAX_RESTORED_BYTES {
            return Err("the backup decompresses past the size limit".into());
        }
        if n == 0 {
            return Err("the backup is empty".into());
        }
        out.flush().map_err(|e| e.to_string())?;
        out.sync_all()
            .map_err(|e| format!("cannot flush the restored index: {e}"))?;
        drop(out);
        fs::rename(&tmp, data_dir.join(DB_FILE))
            .map_err(|e| format!("cannot put the restored index in place: {e}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// True when a gateway has opened the index in place since the rollback moved and restored it:
/// the gateway runs SQLite in WAL mode, which leaves a `-wal` or `-shm`, and the rollback leaves
/// neither (it moves the WAL aside and deletes the `-shm`). Start-up then keeps that index rather
/// than undo onto the moved one (a release whose app predates this slice never finishes a
/// rollback, so its marker can outlive one that worked).
pub fn index_opened_since_move(data_dir: &Path) -> bool {
    ["nimbus.db-wal", SHM]
        .iter()
        .any(|n| fs::symlink_metadata(data_dir.join(n)).is_ok())
}

/// Undoes [`move_aside`] (and a restore): the files now in the index's place are removed, the
/// aside files come back, and the aside folder goes once empty. No aside folder means nothing was
/// moved (`move_aside` creates it first and removes it when it undoes itself, and a stop between
/// recording the rollback and moving the index leaves none): the index in place stays.
pub fn put_back(data_dir: &Path, aside: &str) -> Result<(), String> {
    let dir = data_dir.join(aside);
    match fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Ok(m) if m.file_type().is_dir() => {}
        _ => {
            return Err(format!(
                "{aside} is not a plain folder, so the index cannot be put back"
            ))
        }
    }
    let _ = fs::remove_file(data_dir.join(RESTORE_TMP));
    for name in MOVED.iter().chain(std::iter::once(&SHM)) {
        remove_if_present(&data_dir.join(name))
            .map_err(|e| format!("cannot remove {name}: {e}"))?;
    }
    for name in MOVED {
        let from = dir.join(name);
        if fs::symlink_metadata(&from).is_err() {
            continue;
        }
        fs::rename(&from, data_dir.join(name))
            .map_err(|e| format!("cannot put {name} back: {e}"))?;
    }
    let _ = fs::remove_dir(&dir);
    Ok(())
}

#[cfg(test)]
#[path = "desktop_rollback_db_tests.rs"]
mod tests;
