//! Crash-safe JSON persistence shared by `settings`, `accounts` and `applock`.
//!
//! A plain `std::fs::write` truncates the file first, so a crash or power loss
//! mid-write leaves it empty or half-written. `write_atomic` writes a temp file,
//! flushes it, keeps the last good copy as `<name>.bak`, then renames over the
//! target. `read` falls back to that `.bak` when the main file does not parse.

use serde::{de::DeserializeOwned, Serialize};
use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

/// Outcome of reading a JSON file.
#[derive(Debug, PartialEq)]
pub enum Loaded<T> {
    /// No file (first run).
    Missing,
    Ok(T),
    /// The main file was unreadable; the value came from `<name>.bak`.
    Recovered(T),
    /// The file exists but neither it nor its backup parses.
    Corrupt,
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name: OsString = path.file_name().unwrap_or_default().to_owned();
    name.push(suffix);
    path.with_file_name(name)
}

pub fn backup_path(path: &Path) -> PathBuf {
    sibling(path, ".bak")
}

fn parse<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    // Notepad and PowerShell 5 save UTF-8 with a BOM, which serde_json rejects.
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    serde_json::from_slice(bytes).ok()
}

pub fn read<T: DeserializeOwned>(path: &Path) -> Loaded<T> {
    let bak = backup_path(path);
    // A missing main file is deliberate (first run, or a factory reset), so the
    // backup must not resurrect it. The rename in `write_atomic` leaves no
    // window in which the main file is absent.
    if !path.exists() {
        return Loaded::Missing;
    }
    if let Some(v) = parse(path) {
        return Loaded::Ok(v);
    }
    match parse(&bak) {
        Some(v) => Loaded::Recovered(v),
        None => Loaded::Corrupt,
    }
}

/// Identifies one version of a file. `write_atomic` renames a new file into
/// place, so every save also changes the inode on Unix.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Stamp {
    modified: SystemTime,
    len: u64,
    file: (u64, u64),
}

impl Stamp {
    fn of(path: &Path) -> Option<Self> {
        let meta = std::fs::metadata(path).ok()?;
        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        };
        #[cfg(not(unix))]
        let file = (0, 0);
        Some(Self {
            modified: meta.modified().ok()?,
            len: meta.len(),
            file,
        })
    }

    /// A file changed this recently could change again without a new
    /// timestamp on a coarse clock, so it is read again instead of kept.
    fn settled(&self) -> bool {
        SystemTime::now()
            .duration_since(self.modified)
            .is_ok_and(|age| age > Duration::from_secs(2))
    }
}

type Cached = (Stamp, Box<dyn Any + Send>);
type Cache = HashMap<(PathBuf, TypeId), Cached>;
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);

fn cache() -> MutexGuard<'static, Cache> {
    CACHE.lock().unwrap_or_else(|err| err.into_inner())
}

/// [`read`] for small files that are asked for all the time. An unchanged file
/// is not parsed again. Only a good read is kept, so a missing, recovered or
/// corrupt file takes the same path as before on every call.
pub fn read_cached<T: DeserializeOwned + Clone + Send + 'static>(path: &Path) -> Loaded<T> {
    let key = (path.to_path_buf(), TypeId::of::<T>());
    // Taken before the read: if a save lands in between, the older stamp makes
    // the next call read again.
    let stamp = Stamp::of(path);
    if let Some(stamp) = stamp {
        if let Some((kept, value)) = cache().get(&key) {
            if *kept == stamp {
                if let Some(value) = value.downcast_ref::<T>() {
                    return Loaded::Ok(value.clone());
                }
            }
        }
    }
    let loaded = read::<T>(path);
    match (&loaded, stamp) {
        (Loaded::Ok(value), Some(stamp)) if stamp.settled() => {
            cache().insert(key, (stamp, Box::new(value.clone())));
        }
        _ => {
            cache().remove(&key);
        }
    }
    loaded
}

/// Files written next to `path` that a factory reset must remove as well.
pub fn sidecar_paths(path: &Path) -> Vec<PathBuf> {
    vec![
        backup_path(path),
        sibling(path, ".corrupt"),
        sibling(path, ".tmp"),
    ]
}

/// Atomically replace `path` with `contents`, keeping the previous valid
/// contents as `<name>.bak`.
pub fn write_atomic(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    write_atomic_checked(path, contents, |json| {
        serde_json::from_slice::<serde::de::IgnoredAny>(json).is_ok()
    })
}

fn write_atomic_checked(
    path: &Path,
    contents: &[u8],
    valid_backup: impl FnOnce(&[u8]) -> bool,
) -> std::io::Result<()> {
    let tmp = sibling(path, ".tmp");
    let result = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(contents)?;
        f.sync_all()?;
        drop(f);
        // Only a file that still parses may replace the backup, so a corrupt
        // main file never overwrites the last good copy.
        if let Ok(old) = std::fs::read(path) {
            let json = old.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&old);
            if valid_backup(json) {
                let _ = std::fs::write(backup_path(path), old);
            }
        }
        std::fs::rename(&tmp, path)
    })();
    cache().retain(|(kept, _), _| kept != path);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

pub fn save<T: Serialize + DeserializeOwned>(path: &Path, value: &T) -> std::io::Result<()> {
    let json = serde_json::to_vec_pretty(value)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_atomic_checked(path, &json, |old| serde_json::from_slice::<T>(old).is_ok())
}

/// [`save`] for secrets and revocations: the backup gets the new contents, so
/// a removed or replaced value does not stay on disk.
pub fn save_without_history<T: Serialize + DeserializeOwned>(
    path: &Path,
    value: &T,
) -> std::io::Result<()> {
    save(path, value)?;
    let backup = backup_path(path);
    match std::fs::remove_file(&backup) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    save(&backup, value)
}

/// Keep a copy of an unreadable file next to it (once), so a later save of
/// defaults cannot destroy the only evidence of what was there.
pub fn preserve_corrupt(path: &Path) {
    let dest = sibling(path, ".corrupt");
    if !dest.exists() {
        let _ = std::fs::copy(path, dest);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    struct V {
        n: u32,
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("whatrust-jsonfile-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("f.json")
    }

    fn age(path: &Path, seconds: u64) {
        let then = SystemTime::now() - Duration::from_secs(seconds);
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_modified(then).unwrap();
    }

    fn kept(path: &Path) -> bool {
        cache().contains_key(&(path.to_path_buf(), TypeId::of::<V>()))
    }

    #[test]
    fn cached_reads_follow_saves_and_outside_edits() {
        let p = scratch("cache");
        assert_eq!(read_cached::<V>(&p), Loaded::Missing);
        save(&p, &V { n: 1 }).unwrap();
        assert_eq!(read_cached::<V>(&p), Loaded::Ok(V { n: 1 }));
        assert!(!kept(&p), "a file that just changed is not kept");
        age(&p, 60);
        assert_eq!(read_cached::<V>(&p), Loaded::Ok(V { n: 1 }));
        assert!(kept(&p));
        save(&p, &V { n: 2 }).unwrap();
        assert_eq!(read_cached::<V>(&p), Loaded::Ok(V { n: 2 }));
        age(&p, 60);
        assert_eq!(read_cached::<V>(&p), Loaded::Ok(V { n: 2 }));
        std::fs::write(&p, br#"{"n":3}"#).unwrap();
        assert_eq!(read_cached::<V>(&p), Loaded::Ok(V { n: 3 }));
    }

    #[test]
    fn cached_reads_never_hide_a_missing_or_corrupt_file() {
        let p = scratch("cache-bad");
        save(&p, &V { n: 1 }).unwrap();
        age(&p, 60);
        assert_eq!(read_cached::<V>(&p), Loaded::Ok(V { n: 1 }));
        std::fs::write(&p, b"not json").unwrap();
        assert_eq!(read_cached::<V>(&p), Loaded::Corrupt);
        std::fs::remove_file(&p).unwrap();
        assert_eq!(read_cached::<V>(&p), Loaded::Missing);
        assert!(!kept(&p));
    }

    #[test]
    fn missing_file_is_missing() {
        assert_eq!(read::<V>(&scratch("missing")), Loaded::Missing);
    }

    #[test]
    fn save_then_read_roundtrips_and_leaves_no_tmp() {
        let p = scratch("roundtrip");
        save(&p, &V { n: 1 }).unwrap();
        assert_eq!(read::<V>(&p), Loaded::Ok(V { n: 1 }));
        assert!(!sibling(&p, ".tmp").exists());
    }

    #[test]
    fn second_save_keeps_previous_as_backup() {
        let p = scratch("bak");
        save(&p, &V { n: 1 }).unwrap();
        save(&p, &V { n: 2 }).unwrap();
        assert_eq!(read::<V>(&p), Loaded::Ok(V { n: 2 }));
        assert_eq!(parse::<V>(&backup_path(&p)), Some(V { n: 1 }));
    }

    #[test]
    fn truncated_file_recovers_from_backup() {
        let p = scratch("recover");
        save(&p, &V { n: 1 }).unwrap();
        save(&p, &V { n: 2 }).unwrap();
        std::fs::write(&p, b"{\"n\": ").unwrap();
        assert_eq!(read::<V>(&p), Loaded::Recovered(V { n: 1 }));
    }

    #[test]
    fn corrupt_main_does_not_overwrite_good_backup() {
        let p = scratch("keepbak");
        save(&p, &V { n: 1 }).unwrap();
        save(&p, &V { n: 2 }).unwrap();
        std::fs::write(&p, b"").unwrap();
        save(&p, &V { n: 3 }).unwrap();
        assert_eq!(read::<V>(&p), Loaded::Ok(V { n: 3 }));
        assert_eq!(parse::<V>(&backup_path(&p)), Some(V { n: 1 }));
    }

    #[test]
    fn wrong_schema_does_not_replace_a_usable_backup() {
        let p = scratch("wrong-schema");
        save(&p, &V { n: 1 }).unwrap();
        save(&p, &V { n: 2 }).unwrap();
        std::fs::write(&p, br#"{"n":"wrong type"}"#).unwrap();
        assert_eq!(read::<V>(&p), Loaded::Recovered(V { n: 1 }));
        save(&p, &V { n: 3 }).unwrap();
        assert_eq!(parse::<V>(&backup_path(&p)), Some(V { n: 1 }));
    }

    #[test]
    fn utf8_bom_is_tolerated() {
        let p = scratch("bom");
        std::fs::write(&p, b"\xEF\xBB\xBF{\"n\": 7}").unwrap();
        assert_eq!(read::<V>(&p), Loaded::Ok(V { n: 7 }));
    }

    #[test]
    fn bom_file_is_preserved_as_backup_on_save() {
        let p = scratch("bom-backup");
        std::fs::write(&p, b"\xEF\xBB\xBF{\"n\": 7}").unwrap();
        save(&p, &V { n: 8 }).unwrap();
        assert_eq!(parse::<V>(&backup_path(&p)), Some(V { n: 7 }));
    }

    #[test]
    fn corrupt_without_backup_is_corrupt() {
        let p = scratch("corrupt");
        std::fs::write(&p, b"not json").unwrap();
        assert_eq!(read::<V>(&p), Loaded::Corrupt);
    }

    #[test]
    fn deleted_main_is_not_resurrected_from_backup() {
        let p = scratch("nomain");
        save(&p, &V { n: 1 }).unwrap();
        save(&p, &V { n: 2 }).unwrap();
        std::fs::remove_file(&p).unwrap();
        assert_eq!(read::<V>(&p), Loaded::Missing);
    }

    #[test]
    fn sidecar_paths_lists_bak_and_corrupt() {
        let p = Path::new("/x/accounts.json");
        let s = sidecar_paths(p);
        assert!(s.contains(&PathBuf::from("/x/accounts.json.bak")));
        assert!(s.contains(&PathBuf::from("/x/accounts.json.corrupt")));
    }

    #[test]
    fn preserve_corrupt_copies_once() {
        let p = scratch("preserve");
        std::fs::write(&p, b"first").unwrap();
        preserve_corrupt(&p);
        std::fs::write(&p, b"second").unwrap();
        preserve_corrupt(&p);
        assert_eq!(std::fs::read(sibling(&p, ".corrupt")).unwrap(), b"first");
    }
}
