//! Permanent voice and video transcripts, one SQLite file per WhatsApp account.
//!
//! Notes live in `app_data_dir/transcripts/<account-id>.sqlite`, beside that
//! account's profile. A row is pruned only when the page reports that its
//! message disappeared or was deleted for everyone. Lookup reads one row. A second
//! transcription of the same note claims the existing row instead of calling
//! FluidVoice again.
//!
//! The pre-account `voice-transcripts.json` is imported once into
//! `transcripts/legacy.sqlite`. The first account to open a legacy note takes
//! it. The JSON stays in the config directory so an interrupted import can be
//! repeated; [`LEGACY_MARKER`] stops it from being read twice.

use crate::jsonfile::Loaded;
use regex::RegexBuilder;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const LEGACY_JSON: &str = "voice-transcripts.json";
pub const LEGACY_MARKER: &str = "voice-transcripts.imported";

const LEGACY_DB: &str = "legacy.sqlite";
static OWNER_GATE: Mutex<()> = Mutex::new(());

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS note (
  storage_key TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  id TEXT NOT NULL,
  chat TEXT NOT NULL DEFAULT '',
  from_me INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  at_ms INTEGER NOT NULL DEFAULT 0,
  saved_ms INTEGER NOT NULL DEFAULT 0,
  translation TEXT,
  translation_key TEXT,
  summary TEXT,
  summary_key TEXT,
  claimed_ms INTEGER NOT NULL DEFAULT 0,
  media TEXT NOT NULL DEFAULT 'voice',
  translation_claim_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS note_chat ON note(chat, at_ms);
CREATE INDEX IF NOT EXISTS note_token ON note(token);
CREATE TABLE IF NOT EXISTS message_summary (
  chat TEXT NOT NULL,
  token TEXT NOT NULL,
  summary TEXT NOT NULL,
  PRIMARY KEY(chat, token)
);
CREATE TABLE IF NOT EXISTS message_translation (
  chat TEXT NOT NULL,
  token TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  target TEXT NOT NULL,
  translation TEXT NOT NULL,
  PRIMARY KEY(chat, token)
);
CREATE TABLE IF NOT EXISTS auto_translate_chat (
  chat TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  offered INTEGER NOT NULL DEFAULT 0,
  since_ms INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS auto_translate_job (
  chat TEXT NOT NULL,
  token TEXT NOT NULL,
  generation INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  target TEXT NOT NULL,
  state TEXT NOT NULL,
  claimed_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(chat, token)
);
CREATE TABLE IF NOT EXISTS auto_translate_scan (
  chat TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  before_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auto_translate_boundary (
  chat TEXT NOT NULL,
  generation INTEGER NOT NULL,
  token TEXT NOT NULL,
  PRIMARY KEY(chat, generation, token)
);
CREATE TABLE IF NOT EXISTS message_expiry (
  token TEXT PRIMARY KEY,
  expires_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS voice_failure (
  storage_key TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0,
  failed_ms INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS message_edit (
  token TEXT PRIMARY KEY,
  edited_ms INTEGER NOT NULL
);
";

/// State of a note whose last transcription failed. See [`fail`].
pub const FAILED: &str = "failed";

#[derive(Clone, Debug)]
pub struct Note {
    pub token: String,
    pub id: String,
    pub chat: String,
    pub from_me: bool,
    pub state: String,
    pub text: String,
    pub at_ms: u64,
    pub saved_ms: u64,
    pub translation: Option<String>,
    pub translation_key: Option<String>,
    pub summary: Option<String>,
    pub summary_key: Option<String>,
    pub claimed_ms: u64,
    pub media: String,
}

pub struct NewNote {
    pub id: String,
    pub at_ms: u64,
    pub media: &'static str,
}

pub enum Claim {
    /// This caller owns FluidVoice. The number is the claim generation.
    Owned(u64),
    Ready(Box<Note>),
    Busy,
}

#[derive(Default, Deserialize)]
struct LegacyFile {
    #[serde(default)]
    items: BTreeMap<String, LegacyEntry>,
}

#[derive(Default, Deserialize)]
struct LegacyEntry {
    #[serde(default)]
    text: String,
    #[serde(default)]
    at: u64,
    #[serde(default)]
    translation: Option<String>,
    #[serde(default)]
    translation_key: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    summary_key: Option<String>,
}

fn storage_profile(account: &str) -> Option<&str> {
    if let Some((profile, digest)) = account.split_once('~') {
        return (crate::todo::valid_account_id(profile)
            && digest.len() == 64
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        .then_some(profile);
    }
    crate::todo::valid_account_id(account).then_some(account)
}

pub(crate) fn profile_of(account: &str) -> Result<&str, String> {
    storage_profile(account).ok_or_else(|| "bad_account".into())
}

#[derive(Serialize, Deserialize)]
struct ProfileOwner {
    identity: [u8; 32],
}

pub(crate) fn storage_for_identity(
    dir: &Path,
    profile: &str,
    identity: [u8; 32],
) -> Result<String, String> {
    use std::fmt::Write;
    if !crate::todo::valid_account_id(profile) {
        return Err("bad_account".into());
    }
    let _guard = OWNER_GATE.lock().unwrap_or_else(|err| err.into_inner());
    std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    let path = dir.join(format!("{profile}.owner.json"));
    let owner = match crate::jsonfile::read::<ProfileOwner>(&path) {
        Loaded::Ok(owner) | Loaded::Recovered(owner) => owner,
        Loaded::Missing => {
            let owner = ProfileOwner { identity };
            crate::jsonfile::save(&path, &owner).map_err(|err| err.to_string())?;
            owner
        }
        Loaded::Corrupt => return Err("transcript_owner_corrupt".into()),
    };
    if owner.identity == identity {
        return Ok(profile.to_string());
    }
    let mut key = format!("{profile}~");
    for byte in identity {
        let _ = write!(&mut key, "{byte:02x}");
    }
    Ok(key)
}

pub(crate) fn identity_for_storage(dir: &Path, account: &str) -> Result<[u8; 32], String> {
    let profile = profile_of(account)?;
    if let Some((_, hex)) = account.split_once('~') {
        let mut identity = [0; 32];
        for (index, byte) in identity.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16)
                .map_err(|_| "bad_account")?;
        }
        return Ok(identity);
    }
    match crate::jsonfile::read::<ProfileOwner>(&dir.join(format!("{profile}.owner.json"))) {
        Loaded::Ok(owner) | Loaded::Recovered(owner) => Ok(owner.identity),
        _ => Err("identity_unavailable".into()),
    }
}

fn db_path(dir: &Path, account: &str) -> Result<PathBuf, String> {
    if storage_profile(account).is_none() {
        return Err("bad_account".into());
    }
    Ok(dir.join(format!("{account}.sqlite")))
}

fn legacy_path(dir: &Path) -> PathBuf {
    dir.join(LEGACY_DB)
}

/// Idle connections, one per database, so a lookup does not open the file and
/// check its schema again. A caller owns its connection until it drops it;
/// callers that overlap open their own.
#[derive(Default)]
struct Pool {
    idle: Vec<(PathBuf, FileId, Connection)>,
    /// Raised by `close_idle`. A connection handed out earlier is then closed
    /// instead of returned, so it cannot outlive its deleted file.
    epoch: u64,
}

const MAX_IDLE: usize = 4;
static POOL: Mutex<Pool> = Mutex::new(Pool {
    idle: Vec::new(),
    epoch: 0,
});

fn pool() -> std::sync::MutexGuard<'static, Pool> {
    POOL.lock().unwrap_or_else(|err| err.into_inner())
}

type FileId = (u64, u64);

/// Tells a recreated file from the one a connection has open. Windows does not
/// let an open database be replaced, so existing is enough there.
fn file_id(path: &Path) -> Option<FileId> {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        Some((0, 0))
    }
}

/// Close every idle connection before files are deleted.
fn close_idle() {
    let mut pool = pool();
    pool.epoch = pool.epoch.wrapping_add(1);
    pool.idle.clear();
}

struct Pooled {
    conn: Option<Connection>,
    path: PathBuf,
    file: Option<FileId>,
    epoch: u64,
}

impl Pooled {
    /// Close this connection when it is dropped. For callers that attach
    /// another database to it.
    fn retire(&mut self) {
        self.file = None;
    }
}

impl std::ops::Deref for Pooled {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.conn.as_ref().expect("connection is held until drop")
    }
}

impl std::ops::DerefMut for Pooled {
    fn deref_mut(&mut self) -> &mut Connection {
        self.conn.as_mut().expect("connection is held until drop")
    }
}

impl Drop for Pooled {
    fn drop(&mut self) {
        let (Some(conn), Some(file)) = (self.conn.take(), self.file) else {
            return;
        };
        let mut pool = pool();
        if pool.epoch != self.epoch
            || !conn.is_autocommit()
            || pool.idle.iter().any(|(path, _, _)| *path == self.path)
        {
            return;
        }
        if pool.idle.len() >= MAX_IDLE {
            pool.idle.remove(0);
        }
        pool.idle.push((std::mem::take(&mut self.path), file, conn));
    }
}

fn open_path(path: &Path) -> Result<Pooled, String> {
    let (idle, epoch) = {
        let mut pool = pool();
        let at = pool.idle.iter().position(|(kept, _, _)| kept == path);
        (at.map(|at| pool.idle.remove(at)), pool.epoch)
    };
    if let Some((path, file, conn)) = idle {
        if file_id(&path) == Some(file) {
            return Ok(Pooled {
                conn: Some(conn),
                path,
                file: Some(file),
                epoch,
            });
        }
    }
    let conn = open_new(path)?;
    Ok(Pooled {
        conn: Some(conn),
        path: path.to_path_buf(),
        file: file_id(path),
        epoch,
    })
}

fn open_new(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let mut conn = Connection::open(path).map_err(|err| err.to_string())?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|err| err.to_string())?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|err| err.to_string())?;
    conn.execute_batch(SCHEMA).map_err(|err| err.to_string())?;
    migrate_note_keys(&mut conn)?;
    Ok(conn)
}

fn note_primary_key(conn: &Connection) -> Result<String, String> {
    conn.query_row(
        "SELECT name FROM pragma_table_info('note') WHERE pk = 1",
        [],
        |row| row.get(0),
    )
    .map_err(|err| err.to_string())
}

fn migrate_note_keys(conn: &mut Connection) -> Result<(), String> {
    if note_primary_key(conn)? != "token" {
        return Ok(());
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    if note_primary_key(&tx)? == "token" {
        tx.execute_batch("DROP INDEX IF EXISTS note_chat;
            DROP INDEX IF EXISTS note_token;
            ALTER TABLE note RENAME TO note_old;
            CREATE TABLE note (
              storage_key TEXT PRIMARY KEY, token TEXT NOT NULL, id TEXT NOT NULL,
              chat TEXT NOT NULL DEFAULT '', from_me INTEGER NOT NULL DEFAULT 0,
              state TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', at_ms INTEGER NOT NULL DEFAULT 0,
              saved_ms INTEGER NOT NULL DEFAULT 0, translation TEXT, translation_key TEXT,
              summary TEXT, summary_key TEXT, claimed_ms INTEGER NOT NULL DEFAULT 0,
              media TEXT NOT NULL DEFAULT 'voice', translation_claim_ms INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO note SELECT id,token,id,chat,from_me,state,text,at_ms,saved_ms,
              translation,translation_key,summary,summary_key,claimed_ms,media,translation_claim_ms FROM note_old;
            DROP TABLE note_old;
            CREATE INDEX note_chat ON note(chat, at_ms);
            CREATE INDEX note_token ON note(token);")
            .map_err(|err| err.to_string())?;
    }
    tx.commit().map_err(|err| err.to_string())
}

fn open_account(dir: &Path, account: &str) -> Result<Pooled, String> {
    open_path(&db_path(dir, account)?)
}

/// The previous single-instance process can no longer finish these requests.
/// Run before opening account views so no current-process claim can be removed.
pub fn recover_interrupted(dir: &Path) -> Result<(), String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.to_string()),
    };
    for entry in entries {
        let path = entry.map_err(|err| err.to_string())?.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("sqlite") || !path.is_file() {
            continue;
        }
        let conn = open_path(&path)?;
        conn.execute("DELETE FROM note WHERE state = 'running'", [])
            .map_err(|err| err.to_string())?;
        purge_expired(&conn, now_ms())?;
    }
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// What the page knows about how long a message's saved text may be kept.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageLifetime {
    pub id: String,
    /// When a disappearing message goes away.
    #[serde(default)]
    pub expires_ms: Option<u64>,
    /// Deleted for everyone.
    #[serde(default)]
    pub revoked: bool,
    /// The latest edit of the message text.
    #[serde(default)]
    pub edited_ms: Option<u64>,
}

/// Delete the text saved for messages whose time has passed. The expiry rows
/// stay, so a result that was still in flight is removed by a later call.
fn purge_expired(conn: &Connection, now: u64) -> Result<(), String> {
    for table in [
        "note",
        "voice_failure",
        "message_translation",
        "message_summary",
        "auto_translate_job",
    ] {
        conn.execute(
            &format!(
                "DELETE FROM {table} WHERE token IN (
                   SELECT token FROM message_expiry WHERE expires_ms <= ?1
                   UNION ALL
                   SELECT token || '_out' FROM message_expiry WHERE expires_ms <= ?1)"
            ),
            [now],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

fn record_lifetimes(
    conn: &mut Connection,
    items: &[MessageLifetime],
    now: u64,
) -> Result<(), String> {
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    for item in items {
        let Ok(token) = token_of(&item.id) else {
            continue;
        };
        let token = if item.id.starts_with("true_") {
            token.strip_suffix("_out").unwrap_or(&token).to_owned()
        } else {
            token
        };
        let expires = if item.revoked {
            Some(0)
        } else {
            item.expires_ms
        };
        if let Some(expires) = expires {
            tx.execute(
                "INSERT INTO message_expiry(token, expires_ms) VALUES (?1, ?2)
                 ON CONFLICT(token) DO UPDATE SET expires_ms = MIN(expires_ms, excluded.expires_ms)",
                params![token, expires.min(i64::MAX as u64)],
            )
            .map_err(|err| err.to_string())?;
        }
        let Some(edited) = item.edited_ms else {
            continue;
        };
        let newer = tx
            .execute(
                "INSERT INTO message_edit(token, edited_ms) VALUES (?1, ?2)
                 ON CONFLICT(token) DO UPDATE SET edited_ms = excluded.edited_ms
                 WHERE excluded.edited_ms > message_edit.edited_ms",
                params![token, edited.min(i64::MAX as u64)],
            )
            .map_err(|err| err.to_string())?;
        if newer == 0 {
            continue;
        }
        // Results made from the earlier text. A running translation is left
        // alone: it may already be working on the new text.
        for sql in [
            "DELETE FROM message_translation WHERE token = ?1 OR token = ?1 || '_out'",
            "DELETE FROM message_summary WHERE token = ?1 OR token = ?1 || '_out'",
            "DELETE FROM auto_translate_job WHERE (token = ?1 OR token = ?1 || '_out') AND state = 'done'",
        ] {
            tx.execute(sql, [&token]).map_err(|err| err.to_string())?;
        }
    }
    purge_expired(&tx, now)?;
    tx.commit().map_err(|err| err.to_string())
}

/// Record what the page reported and remove whatever has expired by `now`.
pub fn apply_lifetimes(
    dir: &Path,
    account: &str,
    items: &[MessageLifetime],
    now: u64,
) -> Result<(), String> {
    let path = db_path(dir, account)?;
    // An expiry is recorded before anything is saved for the message, so a
    // report creates the database. A bare purge does not.
    if !items.is_empty() || path.exists() {
        let mut conn = open_path(&path)?;
        record_lifetimes(&mut conn, items, now)?;
    }
    let legacy = legacy_path(dir);
    if !account.contains('~') && legacy.exists() {
        let mut conn = open_path(&legacy)?;
        record_lifetimes(&mut conn, items, now)?;
    }
    Ok(())
}

fn token_of(id: &str) -> Result<String, String> {
    let token = crate::todo::message_token(id);
    if token.is_empty() {
        Err("bad_id".into())
    } else {
        Ok(token)
    }
}

fn map_note(row: &rusqlite::Row<'_>) -> rusqlite::Result<Note> {
    let from_me: i64 = row.get(3)?;
    Ok(Note {
        token: row.get(0)?,
        id: row.get(1)?,
        chat: row.get(2)?,
        from_me: from_me != 0,
        state: row.get(4)?,
        text: row.get(5)?,
        at_ms: row.get(6)?,
        saved_ms: row.get(7)?,
        translation: row.get(8)?,
        translation_key: row.get(9)?,
        summary: row.get(10)?,
        summary_key: row.get(11)?,
        claimed_ms: row.get(12)?,
        media: row.get(13)?,
    })
}

const NOTE_COLUMNS: &str = "
SELECT token, id, chat, from_me, state, text, at_ms, saved_ms,
       translation, translation_key, summary, summary_key, claimed_ms, media
";

fn select_from(table: &str) -> String {
    format!("{NOTE_COLUMNS} FROM {table}")
}

#[cfg(test)]
fn load_token(conn: &Connection, token: &str) -> Result<Option<Note>, String> {
    conn.query_row(
        &(select_from("note") + " WHERE token = ?1"),
        [token],
        map_note,
    )
    .optional()
    .map_err(|err| err.to_string())
}

#[derive(PartialEq, Eq)]
struct VoiceId<'a> {
    direction: &'a str,
    chat: &'a str,
    token: &'a str,
    participant: Option<&'a str>,
}

fn voice_id(id: &str) -> Option<VoiceId<'_>> {
    let (direction, rest) = id.split_once('_')?;
    if direction != "true" && direction != "false" {
        return None;
    }
    let (chat, mut token) = rest.split_once('_')?;
    if chat.is_empty() || token.is_empty() || !chat.contains('@') {
        return None;
    }
    let mut participant = None;
    if let Some((base, suffix)) = token.rsplit_once('_') {
        if !base.is_empty() && suffix.contains('@') && !suffix.contains('_') {
            token = base;
            participant = Some(suffix);
        }
    }
    if direction == "true" {
        token = token.strip_suffix("_out").unwrap_or(token);
    }
    Some(VoiceId {
        direction,
        chat,
        token,
        participant,
    })
}

pub(crate) fn same_voice(stored: &str, asked: &str) -> bool {
    if stored == asked {
        return true;
    }
    match (voice_id(stored), voice_id(asked)) {
        (Some(a), Some(b)) => {
            a.direction == b.direction
                && a.chat == b.chat
                && a.token == b.token
                && (a.participant.is_none()
                    || b.participant.is_none()
                    || a.participant == b.participant)
        }
        (Some(a), None) => a.token == asked,
        (None, Some(b)) => stored == b.token,
        (None, None) => false,
    }
}

fn find_in_table(conn: &Connection, table: &str, id: &str) -> Result<Option<Note>, String> {
    let token = token_of(id)?;
    let (token, alternate) = if let Some(parsed) = voice_id(id) {
        let alternate = if parsed.direction == "true" {
            format!("{}_out", parsed.token)
        } else {
            parsed.token.to_string()
        };
        (parsed.token.to_string(), alternate)
    } else {
        (token.clone(), token)
    };
    let mut stmt = conn
        .prepare(&(select_from(table) + " WHERE token = ?1 OR token = ?2"))
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map(params![token, alternate], map_note)
        .map_err(|err| err.to_string())?;
    let mut matches = Vec::new();
    for row in rows {
        let note = row.map_err(|err| err.to_string())?;
        if note.id == id {
            return Ok(Some(note));
        }
        if same_voice(&note.id, id) {
            matches.push(note);
        }
    }
    if matches.len() > 1 {
        return Err("ambiguous_message".into());
    }
    Ok(matches.pop())
}

fn load_conn(conn: &Connection, id: &str) -> Result<Option<Note>, String> {
    find_in_table(conn, "note", id)
}

/// The account file only. Does not create a row and does not read the legacy file.
pub fn load(dir: &Path, account: &str, id: &str) -> Result<Option<Note>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(None);
    }
    let conn = open_path(&path)?;
    load_conn(&conn, id)
}

fn adopt(conn: &Connection, legacy: &Path, id: &str) -> Result<Option<Note>, String> {
    if !legacy.exists() {
        return Ok(None);
    }
    drop(open_path(legacy)?);
    conn.execute(
        "ATTACH DATABASE ?1 AS legacy",
        [legacy.to_string_lossy().as_ref()],
    )
    .map_err(|err| err.to_string())?;
    let detach = Detach(conn);
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    if let Some(current) = find_in_table(&tx, "note", id)? {
        tx.commit().map_err(|err| err.to_string())?;
        drop(detach);
        return Ok(Some(current));
    }
    let Some(note) = find_in_table(&tx, "legacy.note", id)? else {
        tx.commit().map_err(|err| err.to_string())?;
        drop(detach);
        return Ok(None);
    };
    tx.execute(
        "INSERT OR IGNORE INTO note (
            storage_key, token, id, chat, from_me, state, text, at_ms, saved_ms,
            translation, translation_key, summary, summary_key, claimed_ms, media, translation_claim_ms
         ) VALUES (?1,?2,?1,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,0)",
        params![
            note.id,
            note.token,
            note.chat,
            note.from_me as i64,
            note.state,
            note.text,
            note.at_ms,
            note.saved_ms,
            note.translation,
            note.translation_key,
            note.summary,
            note.summary_key,
            note.claimed_ms,
            note.media,
        ],
    )
    .map_err(|err| err.to_string())?;
    tx.execute("DELETE FROM legacy.note WHERE storage_key = ?1", [&note.id])
        .map_err(|err| err.to_string())?;
    tx.commit().map_err(|err| err.to_string())?;
    drop(detach);
    Ok(Some(note))
}

struct Detach<'a>(&'a Connection);

impl Drop for Detach<'_> {
    fn drop(&mut self) {
        let _ = self.0.execute("DETACH DATABASE legacy", []);
    }
}

/// Account row, or the legacy row moved into this account.
pub fn read(dir: &Path, account: &str, id: &str) -> Result<Option<Note>, String> {
    if let Some(note) = load(dir, account, id)? {
        return Ok(Some(note));
    }
    if account.contains('~') {
        return Ok(None);
    }
    let legacy = legacy_path(dir);
    if !legacy.exists() {
        return Ok(None);
    }
    let mut conn = open_account(dir, account)?;
    conn.retire();
    adopt(&conn, &legacy, id)
}

pub fn claim(
    dir: &Path,
    account: &str,
    seed: &NewNote,
    now: u64,
    stale_ms: u64,
) -> Result<Claim, String> {
    let mut conn = open_account(dir, account)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| err.to_string())?;
    let result = claim_in(&tx, seed, now, stale_ms)?;
    tx.commit().map_err(|err| err.to_string())?;
    Ok(result)
}

fn claim_in(conn: &Connection, seed: &NewNote, now: u64, stale_ms: u64) -> Result<Claim, String> {
    let token = voice_id(&seed.id)
        .map(|parts| parts.token.to_string())
        .unwrap_or(token_of(&seed.id)?);
    let chat = crate::todo::chat_from_compound(&seed.id).unwrap_or_default();
    let from_me = seed.id.starts_with("true_") as i64;
    let note = find_in_table(conn, "note", &seed.id)?;
    let Some(note) = note else {
        conn.execute(
            "INSERT INTO note (
                storage_key, token, id, chat, from_me, state, text, at_ms, saved_ms, claimed_ms, media
             ) VALUES (?1,?2,?1,?3,?4,'running','',?5,?6,?6,?7)",
            params![seed.id, token, chat, from_me, seed.at_ms, now, seed.media],
        )
        .map_err(|err| err.to_string())?;
        return Ok(Claim::Owned(now));
    };
    if note.state == "ready" {
        if note.text.trim().is_empty() {
            let updated = conn
                .execute(
                    "UPDATE note SET state = 'running', claimed_ms = ?1
                     WHERE storage_key = ?2 AND state = 'ready' AND text = ?3",
                    params![now, note.id, note.text],
                )
                .map_err(|err| err.to_string())?;
            if updated == 1 {
                return Ok(Claim::Owned(now));
            }
            return Ok(Claim::Busy);
        }
        return Ok(Claim::Ready(Box::new(note)));
    }
    if note.state == FAILED {
        let updated = conn
            .execute(
                "UPDATE note SET state = 'running', text = '', claimed_ms = ?1
                 WHERE storage_key = ?2 AND state = ?3",
                params![now, note.id, FAILED],
            )
            .map_err(|err| err.to_string())?;
        return Ok(if updated == 1 {
            Claim::Owned(now)
        } else {
            Claim::Busy
        });
    }
    if now.saturating_sub(note.claimed_ms) >= stale_ms {
        let updated = conn
            .execute(
                "UPDATE note SET claimed_ms = ?1
                 WHERE storage_key = ?2 AND state = 'running' AND claimed_ms = ?3",
                params![now, note.id, note.claimed_ms],
            )
            .map_err(|err| err.to_string())?;
        if updated == 1 {
            return Ok(Claim::Owned(now));
        }
        if let Some(note) = find_in_table(conn, "note", &seed.id)? {
            if note.state == "ready" {
                return Ok(Claim::Ready(Box::new(note)));
            }
        }
    }
    Ok(Claim::Busy)
}

pub fn finish(
    dir: &Path,
    account: &str,
    id: &str,
    text: &str,
    at_ms: u64,
    now: u64,
    generation: u64,
) -> Result<bool, String> {
    let at = if at_ms == 0 { now } else { at_ms };
    let conn = open_account(dir, account)?;
    let Some(note) = find_in_table(&conn, "note", id)? else {
        return Ok(false);
    };
    let updated = conn
        .execute(
            "UPDATE note SET state = 'ready', text = ?1, at_ms = ?2, saved_ms = ?3, claimed_ms = ?3
             WHERE storage_key = ?4 AND state = 'running' AND claimed_ms = ?5",
            params![text, at, now, note.id, generation],
        )
        .map_err(|err| err.to_string())?;
    if updated == 1 {
        conn.execute(
            "DELETE FROM voice_failure WHERE storage_key = ?1",
            [&note.id],
        )
        .map_err(|err| err.to_string())?;
    }
    Ok(updated == 1)
}

/// Keep a claim from going stale while its transcription is queued or retrying.
/// Returns the new generation, or `None` if this caller no longer owns the note.
pub fn refresh_claim(
    dir: &Path,
    account: &str,
    id: &str,
    generation: u64,
    now: u64,
) -> Result<Option<u64>, String> {
    let conn = open_account(dir, account)?;
    let Some(note) = find_in_table(&conn, "note", id)? else {
        return Ok(None);
    };
    let updated = conn
        .execute(
            "UPDATE note SET claimed_ms = ?1
             WHERE storage_key = ?2 AND state = 'running' AND claimed_ms = ?3",
            params![now, note.id, generation],
        )
        .map_err(|err| err.to_string())?;
    Ok((updated == 1).then_some(now))
}

/// End a claim that failed. The row stays, with the error code as its text, so
/// a cloud service is not sent the note again until the user asks. Anything
/// that reads transcripts only looks at `ready` rows.
pub fn fail(
    dir: &Path,
    account: &str,
    id: &str,
    generation: u64,
    code: &str,
) -> Result<bool, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(false);
    }
    let conn = open_path(&path)?;
    let Some(note) = find_in_table(&conn, "note", id)? else {
        return Ok(false);
    };
    let updated = conn
        .execute(
            "UPDATE note SET state = ?1, text = ?2
             WHERE storage_key = ?3 AND state = 'running' AND claimed_ms = ?4",
            params![FAILED, code, note.id, generation],
        )
        .map_err(|err| err.to_string())?;
    Ok(updated == 1)
}

/// The page tries a refused note again for a few minutes, at most a minute
/// apart. Failures this close together are one failure.
pub const FAILURE_SERIES_MS: u64 = 120_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Failures {
    pub count: u32,
    pub last_ms: u64,
}

/// How often local transcription has failed on this note since it last worked.
pub fn local_failures(dir: &Path, account: &str, id: &str) -> Result<Failures, String> {
    let conn = open_account(dir, account)?;
    let Some(note) = find_in_table(&conn, "note", id)? else {
        return Ok(Failures::default());
    };
    failures_of(&conn, &note.id)
}

fn failures_of(conn: &Connection, key: &str) -> Result<Failures, String> {
    conn.query_row(
        "SELECT failures, failed_ms FROM voice_failure WHERE storage_key = ?1",
        [key],
        |row| {
            Ok(Failures {
                count: row.get(0)?,
                last_ms: row.get(1)?,
            })
        },
    )
    .optional()
    .map(Option::unwrap_or_default)
    .map_err(|err| err.to_string())
}

/// Record a local failure. One where the transcriber was not there to try
/// (`tried` is false) only moves the time.
pub fn record_local_failure(
    dir: &Path,
    account: &str,
    id: &str,
    tried: bool,
    now: u64,
) -> Result<(), String> {
    let conn = open_account(dir, account)?;
    let Some(note) = find_in_table(&conn, "note", id)? else {
        return Ok(());
    };
    let before = failures_of(&conn, &note.id)?;
    let separate = before.count == 0 || now.saturating_sub(before.last_ms) >= FAILURE_SERIES_MS;
    let count = before.count + u32::from(tried && separate);
    conn.execute(
        "INSERT INTO voice_failure(storage_key, token, failures, failed_ms) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(storage_key) DO UPDATE SET failures = excluded.failures, failed_ms = excluded.failed_ms",
        params![note.id, note.token, count, now],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

pub fn save_summary(
    dir: &Path,
    account: &str,
    id: &str,
    source_text: &str,
    summary: &str,
    key: &str,
) -> Result<bool, String> {
    let conn = open_account(dir, account)?;
    let Some(note) = find_in_table(&conn, "note", id)? else {
        return Ok(false);
    };
    let updated = conn.execute(
        "UPDATE note SET summary = ?1, summary_key = ?2 WHERE storage_key = ?3 AND state = 'ready' AND text = ?4",
        params![summary, key, note.id, source_text],
    )
    .map_err(|err| err.to_string())?;
    Ok(updated == 1)
}

#[derive(Clone, Debug, Serialize)]
pub struct AutoTranslateChat {
    pub enabled: bool,
    pub offered: bool,
    pub since_ms: u64,
    pub generation: u64,
    pub cursor: Option<String>,
}

pub fn auto_translate_chat(
    dir: &Path,
    account: &str,
    chat: &str,
) -> Result<AutoTranslateChat, String> {
    let conn = open_account(dir, account)?;
    conn.query_row(
        "SELECT enabled, offered, since_ms, generation, (SELECT before_id FROM auto_translate_scan WHERE chat = auto_translate_chat.chat AND generation = auto_translate_chat.generation) FROM auto_translate_chat WHERE chat = ?1",
        [chat],
        |row| {
            Ok(AutoTranslateChat {
                enabled: row.get(0)?,
                offered: row.get(1)?,
                since_ms: row.get(2)?,
                generation: row.get(3)?,
                cursor: row.get(4)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())
    .map(|state| {
        state.unwrap_or(AutoTranslateChat {
            enabled: false,
            offered: false,
            since_ms: 0,
            generation: 0,
            cursor: None,
        })
    })
}

pub fn auto_translate_enabled_chats(
    dir: &Path,
    account: &str,
) -> Result<BTreeMap<String, AutoTranslateChat>, String> {
    let conn = open_account(dir, account)?;
    let mut stmt = conn.prepare("SELECT chat, enabled, offered, since_ms, generation, (SELECT before_id FROM auto_translate_scan WHERE chat = auto_translate_chat.chat AND generation = auto_translate_chat.generation) FROM auto_translate_chat WHERE enabled = 1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                AutoTranslateChat {
                    enabled: row.get(1)?,
                    offered: row.get(2)?,
                    since_ms: row.get(3)?,
                    generation: row.get(4)?,
                    cursor: row.get(5)?,
                },
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut result = BTreeMap::new();
    for row in rows {
        let (chat, state) = row.map_err(|e| e.to_string())?;
        result.insert(chat, state);
    }
    Ok(result)
}

pub fn set_auto_translate_chat(
    dir: &Path,
    account: &str,
    chat: &str,
    enabled: Option<bool>,
    offered: bool,
    now: u64,
    boundary_ids: &[String],
) -> Result<AutoTranslateChat, String> {
    let mut conn = open_account(dir, account)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let was_enabled: bool = tx
        .query_row(
            "SELECT enabled FROM auto_translate_chat WHERE chat = ?1",
            [chat],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(false);
    tx.execute(
        "INSERT INTO auto_translate_chat(chat, enabled, offered, since_ms, generation)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(chat) DO UPDATE SET
           offered = MAX(offered, excluded.offered),
           since_ms = CASE WHEN ?6 IS NOT NULL AND enabled != ?2 AND ?2 THEN ?4 ELSE since_ms END,
           generation = CASE WHEN ?6 IS NOT NULL AND enabled != ?2 THEN generation + 1 ELSE generation END,
           enabled = CASE WHEN ?6 IS NULL THEN enabled ELSE ?2 END",
        params![chat, enabled.unwrap_or(false), offered, if enabled == Some(true) { now } else { 0 }, u64::from(enabled == Some(true)), enabled],
    ).map_err(|e| e.to_string())?;
    if enabled == Some(true) && !was_enabled {
        let generation: u64 = tx
            .query_row(
                "SELECT generation FROM auto_translate_chat WHERE chat = ?1",
                [chat],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM auto_translate_boundary WHERE chat = ?1 AND generation != ?2",
            params![chat, generation],
        )
        .map_err(|e| e.to_string())?;
        for id in boundary_ids {
            tx.execute("INSERT OR IGNORE INTO auto_translate_boundary(chat, generation, token) VALUES (?1, ?2, ?3)", params![chat, generation, token_of(id)?]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    auto_translate_chat(dir, account, chat)
}

pub fn auto_translate_eligible(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    timestamp_ms: u64,
) -> Result<bool, String> {
    let conn = open_account(dir, account)?;
    let token = token_of(id)?;
    conn.query_row(
        "SELECT enabled = 1 AND ?3 >= (since_ms / 1000 * 1000) AND NOT EXISTS (
          SELECT 1 FROM auto_translate_boundary WHERE chat = ?1 AND generation = auto_translate_chat.generation AND token = ?2
        ) FROM auto_translate_chat WHERE chat = ?1",
        params![chat, token, timestamp_ms], |row| row.get(0)
    ).optional().map(|value| value.unwrap_or(false)).map_err(|e| e.to_string())
}

pub fn set_auto_translate_cursor(
    dir: &Path,
    account: &str,
    chat: &str,
    generation: u64,
    before_id: Option<&str>,
) -> Result<(), String> {
    let conn = open_account(dir, account)?;
    if let Some(id) = before_id {
        token_of(id)?;
        conn.execute("INSERT INTO auto_translate_scan(chat, generation, before_id)
          SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM auto_translate_chat WHERE chat = ?1 AND enabled = 1 AND generation = ?2)
          ON CONFLICT(chat) DO UPDATE SET generation = excluded.generation, before_id = excluded.before_id",
          params![chat, generation, id]).map_err(|e| e.to_string())?;
    } else {
        conn.execute(
            "DELETE FROM auto_translate_scan WHERE chat = ?1 AND generation = ?2",
            params![chat, generation],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn claim_auto_translation(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    generation: u64,
    source_hash: &str,
    target: &str,
    now: u64,
) -> Result<bool, String> {
    let conn = open_account(dir, account)?;
    let token = token_of(id)?;
    let count = conn.execute(
        "INSERT INTO auto_translate_job(chat, token, generation, source_hash, target, state, claimed_ms)
         SELECT ?1, ?2, ?3, ?4, ?5, 'running', ?6
         WHERE EXISTS (SELECT 1 FROM auto_translate_chat WHERE chat = ?1 AND enabled = 1 AND generation = ?3)
           AND NOT EXISTS (SELECT 1 FROM message_translation WHERE chat = ?1 AND token = ?2 AND source_hash = ?4 AND target = ?5)
         ON CONFLICT(chat, token) DO UPDATE SET generation = excluded.generation,
           source_hash = excluded.source_hash, target = excluded.target, state = 'running', claimed_ms = excluded.claimed_ms
         WHERE auto_translate_job.generation != excluded.generation
           OR auto_translate_job.source_hash != excluded.source_hash
           OR auto_translate_job.target != excluded.target
           OR (auto_translate_job.state = 'running' AND auto_translate_job.claimed_ms < ?7)",
        params![chat, token, generation, source_hash, target, now, now.saturating_sub(120_000)],
    ).map_err(|e| e.to_string())?;
    Ok(count == 1)
}

/// A rejected claim may be either finished work or a still-running request.
/// Only finished work is safe for the webview to cache across catch-up scans.
pub fn auto_translation_done(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    generation: u64,
    source_hash: &str,
    target: &str,
) -> Result<bool, String> {
    let conn = open_account(dir, account)?;
    let token = token_of(id)?;
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM auto_translate_job WHERE chat = ?1 AND token = ?2 AND generation = ?3 AND source_hash = ?4 AND target = ?5 AND state = 'done')",
        params![chat, token, generation, source_hash, target],
        |row| row.get(0),
    ).map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn finish_auto_translation(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    generation: u64,
    source_hash: &str,
    target: &str,
    claim_ms: u64,
    translation: Option<&str>,
) -> Result<bool, String> {
    let mut conn = open_account(dir, account)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let token = token_of(id)?;
    let changed = tx.execute(
        "UPDATE auto_translate_job SET state = 'done', claimed_ms = 0 WHERE chat = ?1 AND token = ?2 AND generation = ?3 AND source_hash = ?4 AND target = ?5 AND state = 'running' AND claimed_ms = ?6
         AND EXISTS (SELECT 1 FROM auto_translate_chat WHERE chat = ?1 AND enabled = 1 AND generation = ?3)",
        params![chat, token, generation, source_hash, target, claim_ms],
    ).map_err(|e| e.to_string())?;
    if changed == 1 {
        if let Some(text) = translation {
            tx.execute("INSERT INTO message_translation(chat, token, source_hash, target, translation) VALUES (?1, ?2, ?3, ?4, ?5)
                ON CONFLICT(chat, token) DO UPDATE SET source_hash=excluded.source_hash, target=excluded.target, translation=excluded.translation",
                params![chat, token, source_hash, target, text]).map_err(|e| e.to_string())?;
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed == 1)
}

#[allow(clippy::too_many_arguments)]
pub fn release_auto_translation(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    generation: u64,
    source_hash: &str,
    target: &str,
    claim_ms: u64,
) -> Result<(), String> {
    let conn = open_account(dir, account)?;
    conn.execute("DELETE FROM auto_translate_job WHERE chat = ?1 AND token = ?2 AND generation = ?3 AND source_hash = ?4 AND target = ?5 AND state = 'running' AND claimed_ms = ?6",
        params![chat, token_of(id)?, generation, source_hash, target, claim_ms]).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn save_message_translation(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    source_hash: &str,
    target: &str,
    translation: &str,
) -> Result<(), String> {
    let token = token_of(id)?;
    let conn = open_account(dir, account)?;
    conn.execute(
        "INSERT INTO message_translation(chat, token, source_hash, target, translation)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(chat, token) DO UPDATE SET source_hash = excluded.source_hash,
         target = excluded.target, translation = excluded.translation",
        params![chat, token, source_hash, target, translation],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

pub fn matching_message_translation(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    source_hash: &str,
    target: &str,
) -> Result<Option<String>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(None);
    }
    let conn = open_path(&path)?;
    let (token, alternate) = translation_tokens(id)?;
    conn.query_row(
        "SELECT translation FROM message_translation WHERE chat = ?1 AND (token = ?2 OR token = ?3) AND source_hash = ?4 AND target = ?5 ORDER BY token = ?2 DESC LIMIT 1",
        params![chat, token, alternate, source_hash, target],
        |row| row.get(0),
    ).optional().map_err(|err| err.to_string())
}

/// Return a saved translation only when it was made from this exact source.
pub fn source_matched_translation(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    source_hash: &str,
    target: &str,
) -> Result<Option<String>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(None);
    }
    let conn = open_path(&path)?;
    let (token, alternate) = translation_tokens(id)?;
    conn.query_row(
        "SELECT translation FROM message_translation WHERE chat = ?1 AND (token = ?2 OR token = ?3) AND source_hash = ?4 AND target = ?5 ORDER BY token = ?2 DESC LIMIT 1",
        params![chat, token, alternate, source_hash, target],
        |row| row.get(0),
    )
    .optional()
    .map_err(|err| err.to_string())
}

// WA-JS has returned an `_out` suffix for some outgoing message IDs even
// though the corresponding WhatsApp row uses the unsuffixed ID.
fn translation_tokens(id: &str) -> Result<(String, String), String> {
    let token = token_of(id)?;
    let alternate = if id.starts_with("true_") {
        match token.strip_suffix("_out") {
            Some(base) => base.to_owned(),
            None => format!("{token}_out"),
        }
    } else {
        token.clone()
    };
    Ok((token, alternate))
}

pub fn message_translations(
    dir: &Path,
    account: &str,
    chat: &str,
    ids: &[String],
    target: &str,
) -> Result<BTreeMap<String, String>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(BTreeMap::new());
    }
    let conn = open_path(&path)?;
    let mut stmt = conn
        .prepare("SELECT translation FROM message_translation WHERE chat = ?1 AND (token = ?2 OR token = ?3) AND target = ?4 ORDER BY token = ?2 DESC LIMIT 1")
        .map_err(|err| err.to_string())?;
    let mut found = BTreeMap::new();
    for id in ids {
        let (token, alternate) = translation_tokens(id)?;
        let translation: Option<String> = stmt
            .query_row(params![chat, token, alternate, target], |row| row.get(0))
            .optional()
            .map_err(|err| err.to_string())?;
        if let Some(translation) = translation {
            found.insert(token, translation);
        }
    }
    Ok(found)
}

pub fn save_message_summary(
    dir: &Path,
    account: &str,
    chat: &str,
    id: &str,
    summary: &str,
) -> Result<(), String> {
    let token = token_of(id)?;
    let conn = open_account(dir, account)?;
    conn.execute(
        "INSERT INTO message_summary(chat, token, summary) VALUES (?1, ?2, ?3)
         ON CONFLICT(chat, token) DO UPDATE SET summary = excluded.summary",
        params![chat, token, summary],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
}

pub fn message_summaries(
    dir: &Path,
    account: &str,
    chat: &str,
    ids: &[String],
) -> Result<BTreeMap<String, String>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(BTreeMap::new());
    }
    let conn = open_path(&path)?;
    let mut stmt = conn
        .prepare("SELECT summary FROM message_summary WHERE chat = ?1 AND token = ?2")
        .map_err(|err| err.to_string())?;
    let mut found = BTreeMap::new();
    for id in ids {
        let token = token_of(id)?;
        let summary: Option<String> = stmt
            .query_row(params![chat, token], |row| row.get(0))
            .optional()
            .map_err(|err| err.to_string())?;
        if let Some(summary) = summary {
            found.insert(token, summary);
        }
    }
    Ok(found)
}

fn placeholders(count: usize) -> String {
    let mut out = String::new();
    for index in 0..count {
        if index > 0 {
            out.push(',');
        }
        out.push('?');
    }
    out
}

/// Move this chat's imported notes into the account file. Notes already stored
/// for the account are kept; the legacy copies are dropped either way.
fn take_legacy_chats(dir: &Path, account: &str, chats: &[String]) -> Result<(), String> {
    let legacy = legacy_path(dir);
    if chats.is_empty() || account.contains('~') || !legacy.exists() {
        return Ok(());
    }
    drop(open_path(&legacy)?);
    let mut conn = open_account(dir, account)?;
    conn.retire();
    conn.execute(
        "ATTACH DATABASE ?1 AS legacy",
        [legacy.to_string_lossy().as_ref()],
    )
    .map_err(|err| err.to_string())?;
    let detach = Detach(&conn);
    let slots = placeholders(chats.len());
    let tx = conn
        .unchecked_transaction()
        .map_err(|err| err.to_string())?;
    tx.execute(
        &format!(
            "INSERT OR IGNORE INTO note
             SELECT * FROM legacy.note WHERE state = 'ready' AND chat IN ({slots})"
        ),
        rusqlite::params_from_iter(chats.iter()),
    )
    .map_err(|err| err.to_string())?;
    tx.execute(
        &format!("DELETE FROM legacy.note WHERE chat IN ({slots})"),
        rusqlite::params_from_iter(chats.iter()),
    )
    .map_err(|err| err.to_string())?;
    tx.commit().map_err(|err| err.to_string())?;
    drop(detach);
    Ok(())
}

pub fn by_chats(dir: &Path, account: &str, chats: &[String]) -> Result<Vec<Note>, String> {
    if chats.is_empty() {
        return Ok(Vec::new());
    }
    take_legacy_chats(dir, account, chats)?;
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let conn = open_path(&path)?;
    let mut sql = select_from("note");
    sql.push_str(" WHERE state = 'ready' AND chat IN (");
    sql.push_str(&placeholders(chats.len()));
    sql.push_str(") ORDER BY at_ms, token");
    let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(chats.iter()), map_note)
        .map_err(|err| err.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())
}

pub fn by_tokens(dir: &Path, account: &str, ids: &[String]) -> Result<Vec<Note>, String> {
    let mut notes = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let path = db_path(dir, account)?;
    let conn = path.exists().then(|| open_path(&path)).transpose()?;
    let legacy = legacy_path(dir).exists();
    for id in ids {
        if token_of(id).is_err() {
            continue;
        }
        let found = if let Some(conn) = &conn {
            match load_conn(conn, id) {
                Err(err) if err == "ambiguous_message" => continue,
                result => result?,
            }
        } else {
            None
        };
        let note = if found.is_none() && legacy {
            read(dir, account, id)?
        } else {
            found
        };
        if let Some(note) = note {
            if seen.insert(note.id.clone()) {
                notes.push(note);
            }
        }
    }
    Ok(notes)
}

const SEARCH_LIMIT: usize = 50;
const SEARCH_QUERY_CHARS: usize = 160;

#[derive(Default, Serialize)]
pub struct SearchResults {
    hits: Vec<SearchHit>,
    has_more: bool,
}

#[derive(Serialize)]
struct SearchHit {
    id: String,
    chat: String,
    at_ms: u64,
    media: String,
    before: String,
    matched: String,
    after: String,
}

/// Search this account's saved transcript text without loading media or calling
/// a provider. Unclaimed legacy rows have no account owner yet.
pub fn search(dir: &Path, account: &str, query: &str) -> Result<SearchResults, String> {
    let path = db_path(dir, account)?;
    let query = query.trim();
    if query.is_empty() || !path.exists() {
        return Ok(SearchResults::default());
    }
    if query.chars().count() > SEARCH_QUERY_CHARS {
        return Err("query_too_long".into());
    }
    let pattern = query
        .split_whitespace()
        .map(regex::escape)
        .collect::<Vec<_>>()
        .join(r"\s+");
    let pattern = RegexBuilder::new(&pattern)
        .case_insensitive(true)
        .build()
        .map_err(|err| err.to_string())?;
    let writer = open_path(&path)?;
    purge_expired(&writer, now_ms())?;
    drop(writer);
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|err| err.to_string())?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|err| err.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, chat, at_ms, media, text FROM note
             WHERE state = 'ready' AND media IN ('voice', 'video') AND text <> ''
             ORDER BY at_ms DESC, token",
        )
        .map_err(|err| err.to_string())?;
    let mut rows = stmt.query([]).map_err(|err| err.to_string())?;
    let mut results = SearchResults::default();
    while let Some(row) = rows.next().map_err(|err| err.to_string())? {
        let value = row.get_ref(4).map_err(|err| err.to_string())?;
        let transcript = value.as_str().map_err(|err| err.to_string())?.trim();
        let Some(found) = pattern.find(transcript) else {
            continue;
        };
        if results.hits.len() == SEARCH_LIMIT {
            results.has_more = true;
            break;
        }
        let prefix = &transcript[..found.start()];
        let suffix = &transcript[found.end()..];
        let from = prefix.char_indices().rev().nth(60);
        let to = suffix.char_indices().nth(100);
        let hit = (|| -> rusqlite::Result<_> {
            Ok(SearchHit {
                id: row.get(0)?,
                chat: row.get(1)?,
                at_ms: row.get(2)?,
                media: row.get(3)?,
                before: match from {
                    Some((index, ch)) => format!("…{}", &prefix[index + ch.len_utf8()..]),
                    None => prefix.to_owned(),
                },
                matched: found.as_str().to_owned(),
                after: match to {
                    Some((index, _)) => format!("{}…", &suffix[..index]),
                    None => suffix.to_owned(),
                },
            })
        })()
        .map_err(|err| err.to_string())?;
        results.hits.push(hit);
    }
    Ok(results)
}

pub fn remove_account(dir: &Path, account: &str) -> Result<(), String> {
    remove_account_with(dir, account, |path| std::fs::remove_file(path))
}

fn remove_account_with(
    dir: &Path,
    account: &str,
    mut remove: impl FnMut(&Path) -> std::io::Result<()>,
) -> Result<(), String> {
    if !crate::todo::valid_account_id(account) {
        return Err("bad_account".into());
    }
    let _guard = OWNER_GATE.lock().unwrap_or_else(|err| err.into_inner());
    // Windows refuses to delete a database that is open.
    close_idle();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Could not inspect transcript files: {error}")),
    };
    let mut databases = Vec::new();
    let mut sidecars = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| format!("Could not inspect transcript file: {error}"))?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let base = name
            .strip_suffix("-wal")
            .or_else(|| name.strip_suffix("-shm"))
            .unwrap_or(name);
        let Some(key) = base.strip_suffix(".sqlite") else {
            continue;
        };
        if storage_profile(key) == Some(account) {
            if name == base {
                databases.push(entry.path());
            } else {
                sidecars.push(entry.path());
            }
        }
    }
    // Do not delete a WAL if its database could not be removed: it may contain
    // the only copy of committed transcripts. Keep the owner until both sets
    // are gone so another login cannot claim surviving files.
    for group in [databases, sidecars] {
        let mut failure = None;
        for path in group {
            if let Err(error) = remove(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    failure.get_or_insert_with(|| {
                        format!(
                            "Could not remove transcript file {}: {error}",
                            path.display()
                        )
                    });
                }
            }
        }
        if let Some(error) = failure {
            return Err(error);
        }
    }
    let owner = dir.join(format!("{account}.owner.json"));
    for path in std::iter::once(owner.clone()).chain(crate::jsonfile::sidecar_paths(&owner)) {
        if let Err(error) = remove(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(format!(
                    "Could not remove transcript owner {}: {error}",
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

/// Import the shared JSON file once. A missing file still writes the marker.
/// A corrupt file does not, so a later recovery can try again.
pub fn import_legacy(dir: &Path, json_path: &Path, marker: &Path) -> Result<(), String> {
    if marker.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    if let Some(parent) = marker.parent() {
        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let file = match crate::jsonfile::read::<LegacyFile>(json_path) {
        Loaded::Ok(file) | Loaded::Recovered(file) => file,
        Loaded::Missing => {
            std::fs::write(marker, b"1").map_err(|err| err.to_string())?;
            return Ok(());
        }
        Loaded::Corrupt => {
            crate::jsonfile::preserve_corrupt(json_path);
            return Err("corrupt".into());
        }
    };
    let conn = open_path(&legacy_path(dir))?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|err| err.to_string())?;
    for (id, entry) in &file.items {
        let Ok(token) = token_of(id) else {
            continue;
        };
        let chat = crate::todo::chat_from_compound(id).unwrap_or_default();
        let from_me = id.starts_with("true_") as i64;
        tx.execute(
            "INSERT INTO note (
                storage_key, token, id, chat, from_me, state, text, at_ms, saved_ms,
                translation, translation_key, summary, summary_key, claimed_ms, media
             ) VALUES (?2,?1,?2,?3,?4,'ready',?5,?6,?6,?7,?8,?9,?10,?6,'voice')
             ON CONFLICT(storage_key) DO UPDATE SET
                text = excluded.text,
                at_ms = excluded.at_ms,
                saved_ms = excluded.saved_ms,
                id = excluded.id,
                translation = excluded.translation,
                translation_key = excluded.translation_key,
                summary = excluded.summary,
                summary_key = excluded.summary_key,
                claimed_ms = excluded.claimed_ms
             WHERE excluded.at_ms >= note.at_ms",
            params![
                token,
                id,
                chat,
                from_me,
                entry.text,
                entry.at,
                entry.translation,
                entry.translation_key,
                entry.summary,
                entry.summary_key,
            ],
        )
        .map_err(|err| err.to_string())?;
    }
    tx.commit().map_err(|err| err.to_string())?;
    std::fs::write(marker, b"1").map_err(|err| err.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_text_is_removed_when_its_message_expires_is_deleted_or_edited() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let id = "true_1555@c.us_LIFETIMEMESSAGE000001";
        let seed = NewNote {
            id: id.into(),
            at_ms: 1,
            media: "voice",
        };
        claim(dir, "default", &seed, 10, 5).unwrap();
        assert!(finish(dir, "default", id, "secret", 1, 11, 10).unwrap());
        save_message_summary(dir, "default", "1555@c.us", id, "point").unwrap();
        let expiring = [MessageLifetime {
            id: format!("{id}_out"),
            expires_ms: Some(100),
            ..Default::default()
        }];
        apply_lifetimes(dir, "default", &expiring, 99).unwrap();
        assert!(load(dir, "default", id).unwrap().is_some());
        apply_lifetimes(dir, "default", &[], 100).unwrap();
        assert!(load(dir, "default", id).unwrap().is_none());
        let ids = [id.to_string()];
        assert!(message_summaries(dir, "default", "1555@c.us", &ids)
            .unwrap()
            .is_empty());

        let edited = "false_1555@c.us_LIFETIMEMESSAGE000002";
        let report = [MessageLifetime {
            id: edited.into(),
            edited_ms: Some(50),
            ..Default::default()
        }];
        let ids = [edited.to_string()];
        save_message_summary(dir, "default", "1555@c.us", edited, "old").unwrap();
        apply_lifetimes(dir, "default", &report, 100).unwrap();
        assert!(message_summaries(dir, "default", "1555@c.us", &ids)
            .unwrap()
            .is_empty());
        save_message_summary(dir, "default", "1555@c.us", edited, "new").unwrap();
        apply_lifetimes(dir, "default", &report, 100).unwrap();
        assert_eq!(
            message_summaries(dir, "default", "1555@c.us", &ids)
                .unwrap()
                .len(),
            1
        );
        let revoked = [MessageLifetime {
            id: edited.into(),
            revoked: true,
            ..Default::default()
        }];
        apply_lifetimes(dir, "default", &revoked, 100).unwrap();
        assert!(message_summaries(dir, "default", "1555@c.us", &ids)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_refreshed_claim_is_not_taken_over() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let id = "false_1555@c.us_HEARTBEATMESSAGE0001";
        let seed = NewNote {
            id: id.into(),
            at_ms: 1,
            media: "voice",
        };
        claim(dir, "default", &seed, 100, 50).unwrap();
        assert_eq!(
            refresh_claim(dir, "default", id, 100, 140).unwrap(),
            Some(140)
        );
        assert!(matches!(
            claim(dir, "default", &seed, 160, 50).unwrap(),
            Claim::Busy
        ));
        assert_eq!(refresh_claim(dir, "default", id, 100, 170).unwrap(), None);
        assert!(finish(dir, "default", id, "text", 1, 180, 140).unwrap());
    }

    #[test]
    fn connections_are_reused_but_never_outlive_a_deleted_database() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let path = db_path(&dir, "default").unwrap();
        let idle = |path: &Path| pool().idle.iter().any(|(kept, _, _)| kept == path);
        let first = open_account(&dir, "default").unwrap();
        first
            .execute("CREATE TEMP TABLE same_connection (x)", [])
            .unwrap();
        // An overlapping caller gets its own connection.
        let second = open_account(&dir, "default").unwrap();
        assert!(second.prepare("SELECT x FROM same_connection").is_err());
        drop(first);
        drop(second);
        // Another test may delete an account and close every idle connection.
        if idle(&path) {
            drop(open_account(&dir, "default").unwrap());
        }
        let held = open_account(&dir, "default").unwrap();
        remove_account(&dir, "default").ok();
        drop(held);
        assert!(
            !idle(&path),
            "a connection from before the removal is closed"
        );
        remove_account(&dir, "default").unwrap();
        assert!(!path.exists());
        let fresh = open_account(&dir, "default").unwrap();
        assert!(path.exists());
        let notes: i64 = fresh
            .query_row("SELECT count(*) FROM note", [], |row| row.get(0))
            .unwrap();
        assert_eq!(notes, 0);
    }

    #[test]
    fn profile_storage_keeps_legacy_data_with_its_first_login() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(id, 1), 1, 180_000).unwrap(),
            Claim::Owned(1)
        ));
        assert!(finish(&dir, "default", id, "first login", 1, 2, 1).unwrap());
        let first = storage_for_identity(&dir, "default", [1; 32]).unwrap();
        let second = storage_for_identity(&dir, "default", [2; 32]).unwrap();
        assert_eq!(first, "default");
        assert_ne!(first, second);
        assert_eq!(profile_of(&second).unwrap(), "default");
        assert_eq!(identity_for_storage(&dir, &first).unwrap(), [1; 32]);
        assert_eq!(identity_for_storage(&dir, &second).unwrap(), [2; 32]);
        assert_eq!(load(&dir, &first, id).unwrap().unwrap().text, "first login");
        assert!(load(&dir, &second, id).unwrap().is_none());
        assert!(matches!(
            claim(&dir, &second, &seed(id, 3), 3, 180_000).unwrap(),
            Claim::Owned(3)
        ));
        assert!(finish(&dir, &second, id, "second login", 3, 4, 3).unwrap());
        assert_eq!(
            load(&dir, &second, id).unwrap().unwrap().text,
            "second login"
        );
        set_auto_translate_chat(&dir, &first, "1555@c.us", Some(true), true, 10, &[]).unwrap();
        assert!(
            auto_translate_chat(&dir, &first, "1555@c.us")
                .unwrap()
                .enabled
        );
        assert!(
            !auto_translate_chat(&dir, &second, "1555@c.us")
                .unwrap()
                .enabled
        );
        save_message_summary(&dir, &first, "1555@c.us", id, "private summary").unwrap();
        assert!(message_summaries(&dir, &second, "1555@c.us", &[id.into()])
            .unwrap()
            .is_empty());
        assert_eq!(
            storage_for_identity(&dir, "default", [1; 32]).unwrap(),
            first
        );
        assert!(db_path(&dir, "default~../../x").is_err());
        let other = storage_for_identity(&dir, "acct-3", [1; 32]).unwrap();
        assert!(matches!(
            claim(&dir, &other, &seed(id, 1), 1, 180_000).unwrap(),
            Claim::Owned(1)
        ));
        remove_account(&dir, "default").unwrap();
        assert!(!db_path(&dir, &first).unwrap().exists());
        assert!(!db_path(&dir, &second).unwrap().exists());
        assert!(db_path(&dir, &other).unwrap().exists());
        assert!(!dir.join("default.owner.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_inflight_transcription_finishes_in_its_original_login() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let first = storage_for_identity(&dir, "default", [1; 32]).unwrap();
        assert!(matches!(
            claim(&dir, &first, &seed(id, 1), 1, 180_000).unwrap(),
            Claim::Owned(1)
        ));
        let second = storage_for_identity(&dir, "default", [2; 32]).unwrap();
        assert!(matches!(
            claim(&dir, &second, &seed(id, 2), 2, 180_000).unwrap(),
            Claim::Owned(2)
        ));
        assert!(finish(&dir, &second, id, "second", 2, 3, 2).unwrap());
        assert!(finish(&dir, &first, id, "first", 1, 4, 1).unwrap());
        assert_eq!(load(&dir, &first, id).unwrap().unwrap().text, "first");
        assert_eq!(load(&dir, &second, id).unwrap().unwrap().text, "second");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_profile_owner_is_not_reassigned_to_another_login() {
        let dir = scratch();
        assert_eq!(
            storage_for_identity(&dir, "default", [1; 32]).unwrap(),
            "default"
        );
        std::fs::write(dir.join("default.owner.json"), b"broken").unwrap();
        assert_eq!(
            storage_for_identity(&dir, "default", [2; 32]).unwrap_err(),
            "transcript_owner_corrupt"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_account_cleanup_keeps_old_transcripts_bound_to_their_owner() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let first = storage_for_identity(&dir, "default", [1; 32]).unwrap();
        assert!(matches!(
            claim(&dir, &first, &seed(id, 1), 1, 180_000).unwrap(),
            Claim::Owned(1)
        ));
        assert!(finish(&dir, &first, id, "private", 1, 2, 1).unwrap());
        let database = db_path(&dir, &first).unwrap();
        let sidecar = dir.join(format!("default~{}.sqlite-wal", "02".repeat(32)));
        std::fs::write(&sidecar, b"pending WAL").unwrap();
        let error = remove_account_with(&dir, "default", |path| {
            if path == database {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "locked",
                ))
            } else {
                std::fs::remove_file(path)
            }
        })
        .unwrap_err();
        assert!(error.contains("Could not remove transcript file"));
        assert!(error.contains(&database.display().to_string()));
        assert!(dir.join("default.owner.json").exists());
        assert!(sidecar.exists());
        let second = storage_for_identity(&dir, "default", [2; 32]).unwrap();
        assert_ne!(first, second);
        assert!(load(&dir, &second, id).unwrap().is_none());
        assert_eq!(load(&dir, &first, id).unwrap().unwrap().text, "private");
        remove_account(&dir, "default").unwrap();
        assert!(!database.exists());
        assert!(!dir.join("default.owner.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(1);

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "whatrust-notes-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed(id: &str, at: u64) -> NewNote {
        NewNote {
            id: id.into(),
            at_ms: at,
            media: "voice",
        }
    }

    #[test]
    fn voice_summary_is_saved_only_for_the_transcript_it_summarized() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(id, 1), 100, 1_000).unwrap(),
            Claim::Owned(100)
        ));
        assert!(finish(&dir, "default", id, "original", 1, 101, 100).unwrap());
        assert!(save_summary(&dir, "default", id, "original", "summary", "model").unwrap());
        let conn = open_account(&dir, "default").unwrap();
        conn.execute(
            "UPDATE note SET text='replacement', summary=NULL, summary_key=NULL",
            [],
        )
        .unwrap();
        assert!(!save_summary(&dir, "default", id, "original", "stale", "model").unwrap());
        assert_eq!(load(&dir, "default", id).unwrap().unwrap().summary, None);
        conn.execute("DELETE FROM note", []).unwrap();
        assert!(!save_summary(&dir, "default", id, "original", "stale", "model").unwrap());
        drop(conn);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn opt_in_boundary_and_catchup_cursor_survive_restart() {
        let dir = scratch();
        let chat = "1555@c.us";
        let old = "false_1555@c.us_OLDMESSAGE000001";
        let new = "false_1555@c.us_NEWMESSAGE000001";
        let state = set_auto_translate_chat(
            &dir,
            "default",
            chat,
            Some(true),
            true,
            12_345,
            &[old.into()],
        )
        .unwrap();
        assert!(!auto_translate_eligible(&dir, "default", chat, old, 12_000).unwrap());
        assert!(auto_translate_eligible(&dir, "default", chat, new, 12_000).unwrap());
        assert!(!auto_translate_eligible(&dir, "default", chat, new, 11_000).unwrap());
        set_auto_translate_cursor(&dir, "default", chat, state.generation, Some(new)).unwrap();
        let reloaded = auto_translate_enabled_chats(&dir, "default").unwrap();
        assert_eq!(reloaded[chat].cursor.as_deref(), Some(new));
        set_auto_translate_chat(&dir, "default", chat, Some(false), true, 13_000, &[]).unwrap();
        let next =
            set_auto_translate_chat(&dir, "default", chat, Some(true), true, 14_000, &[]).unwrap();
        assert_eq!(next.cursor, None);
        set_auto_translate_cursor(&dir, "default", chat, state.generation, Some(old)).unwrap();
        assert_eq!(
            auto_translate_chat(&dir, "default", chat).unwrap().cursor,
            None
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn automatic_translation_claims_are_scoped_and_respect_opt_out() {
        let dir = scratch();
        let chat = "1555@c.us";
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let state =
            set_auto_translate_chat(&dir, "default", chat, Some(true), true, 100, &[]).unwrap();
        assert!(state.enabled);
        assert_eq!(state.since_ms, 100);
        assert!(claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English",
            110
        )
        .unwrap());
        assert!(!claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English",
            111
        )
        .unwrap());
        assert!(
            !auto_translation_done(&dir, "default", chat, id, state.generation, "a", "English")
                .unwrap(),
            "a running claim must remain retryable"
        );
        set_auto_translate_chat(&dir, "default", chat, Some(false), true, 112, &[]).unwrap();
        assert!(!finish_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English",
            110,
            Some("Hi")
        )
        .unwrap());
        let state =
            set_auto_translate_chat(&dir, "default", chat, Some(true), true, 120, &[]).unwrap();
        assert_eq!(state.since_ms, 120);
        assert!(claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English",
            121
        )
        .unwrap());
        assert!(finish_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English",
            121,
            Some("Hi")
        )
        .unwrap());
        assert!(
            auto_translation_done(&dir, "default", chat, id, state.generation, "a", "English")
                .unwrap()
        );
        assert!(
            !auto_translation_done(
                &dir,
                "default",
                chat,
                id,
                state.generation,
                "changed",
                "English"
            )
            .unwrap(),
            "edited text must not reuse a completed result"
        );
        assert!(
            !auto_translation_done(
                &dir,
                "default",
                chat,
                id,
                state.generation + 1,
                "a",
                "English"
            )
            .unwrap(),
            "a different generation must not reuse a completed job"
        );
        assert!(
            claim_auto_translation(
                &dir,
                "default",
                chat,
                id,
                state.generation,
                "a",
                "Spanish",
                123
            )
            .unwrap(),
            "changing the target language must translate the message again"
        );
        assert!(
            !auto_translation_done(&dir, "default", chat, id, state.generation, "a", "Spanish")
                .unwrap(),
            "the previous language must not count as finished for the new target"
        );
        assert!(!claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English",
            122
        )
        .unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stale_automatic_claim_cannot_finish_or_release_its_replacement() {
        let dir = scratch();
        let chat = "1555@c.us";
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let state =
            set_auto_translate_chat(&dir, "default", chat, Some(true), true, 1, &[]).unwrap();
        assert!(claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "hash",
            "English",
            100
        )
        .unwrap());
        assert!(claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "hash",
            "English",
            120_101
        )
        .unwrap());
        assert!(!finish_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "hash",
            "English",
            100,
            Some("old")
        )
        .unwrap());
        release_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "hash",
            "English",
            100,
        )
        .unwrap();
        assert!(finish_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "hash",
            "English",
            120_101,
            Some("new")
        )
        .unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_finished_automatic_jobs_can_be_cached() {
        let dir = scratch();
        let chat = "1555@c.us";
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let state =
            set_auto_translate_chat(&dir, "default", chat, Some(true), true, 100, &[]).unwrap();
        save_message_translation(&dir, "default", chat, id, "a", "English", "Hi").unwrap();
        assert!(!claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English",
            110
        )
        .unwrap());
        assert!(
            !auto_translation_done(&dir, "default", chat, id, state.generation, "a", "English")
                .unwrap(),
            "a manual translation must not hide a later target-language change"
        );
        assert!(claim_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "Spanish",
            111
        )
        .unwrap());
        assert!(!auto_translation_done(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "English"
        )
        .unwrap());
        assert!(finish_auto_translation(
            &dir,
            "default",
            chat,
            id,
            state.generation,
            "a",
            "Spanish",
            111,
            None
        )
        .unwrap());
        assert!(
            auto_translation_done(&dir, "default", chat, id, state.generation, "a", "Spanish")
                .unwrap(),
            "a completed no-translation decision is cacheable for its target"
        );
        assert!(
            !auto_translation_done(&dir, "default", chat, id, state.generation, "a", "English")
                .unwrap(),
            "the previous target's decision must not be reused"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn outgoing_translation_finds_legacy_suffixed_message_id() {
        let dir = scratch();
        let chat = "1555@c.us";
        let old_id = "true_1555@c.us_ABCDEFGHIJKLMNOP_out";
        let row_id = "true_1555@c.us_ABCDEFGHIJKLMNOP";
        save_message_translation(&dir, "default", chat, old_id, "hash", "English", "Hello")
            .unwrap();
        let found =
            message_translations(&dir, "default", chat, &[row_id.to_string()], "English").unwrap();
        assert_eq!(
            found.get("ABCDEFGHIJKLMNOP").map(String::as_str),
            Some("Hello")
        );
        assert_eq!(
            source_matched_translation(&dir, "default", chat, row_id, "hash", "English")
                .unwrap()
                .as_deref(),
            Some("Hello")
        );
        assert!(
            source_matched_translation(&dir, "default", chat, row_id, "changed", "English")
                .unwrap()
                .is_none()
        );
        assert!(message_translations(
            &dir,
            "default",
            chat,
            &["false_1555@c.us_ABCDEFGHIJKLMNOP".to_string()],
            "English"
        )
        .unwrap()
        .is_empty());
        save_message_translation(
            &dir, "default", chat, row_id, "new-hash", "English", "Updated",
        )
        .unwrap();
        assert_eq!(
            source_matched_translation(&dir, "default", chat, old_id, "new-hash", "English")
                .unwrap()
                .as_deref(),
            Some("Updated")
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn message_translations_are_scoped_to_account_and_chat() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let ids = vec!["ABCDEFGHIJKLMNOP".to_string()];
        save_message_translation(&dir, "default", "1555@c.us", id, "hash", "English", "Hello")
            .unwrap();
        assert_eq!(
            source_matched_translation(&dir, "default", "1555@c.us", id, "hash", "English")
                .unwrap()
                .as_deref(),
            Some("Hello")
        );
        assert!(
            source_matched_translation(&dir, "default", "1555@c.us", id, "edited", "English")
                .unwrap()
                .is_none()
        );
        assert!(
            source_matched_translation(&dir, "acct-1", "1555@c.us", id, "hash", "English")
                .unwrap()
                .is_none()
        );
        assert!(
            source_matched_translation(&dir, "default", "1666@c.us", id, "hash", "English")
                .unwrap()
                .is_none()
        );
        assert_eq!(
            message_translations(&dir, "default", "1555@c.us", &ids, "English")
                .unwrap()
                .get("ABCDEFGHIJKLMNOP")
                .map(String::as_str),
            Some("Hello")
        );
        assert!(
            message_translations(&dir, "default", "1666@c.us", &ids, "English")
                .unwrap()
                .is_empty()
        );
        assert!(
            message_translations(&dir, "acct-1", "1555@c.us", &ids, "English")
                .unwrap()
                .is_empty()
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn message_summaries_survive_reload_and_are_scoped_to_account_and_chat() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let ids = vec!["ABCDEFGHIJKLMNOP".to_string()];
        save_message_summary(&dir, "default", "1555@c.us", id, "First point").unwrap();
        assert_eq!(
            message_summaries(&dir, "default", "1555@c.us", &ids)
                .unwrap()
                .get("ABCDEFGHIJKLMNOP")
                .map(String::as_str),
            Some("First point")
        );
        assert!(message_summaries(&dir, "default", "1666@c.us", &ids)
            .unwrap()
            .is_empty());
        assert!(message_summaries(&dir, "acct-1", "1555@c.us", &ids)
            .unwrap()
            .is_empty());
        save_message_summary(&dir, "default", "1555@c.us", id, "Updated point").unwrap();
        assert_eq!(
            message_summaries(&dir, "default", "1555@c.us", &ids)
                .unwrap()
                .get("ABCDEFGHIJKLMNOP")
                .map(String::as_str),
            Some("Updated point")
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn search_finds_saved_voice_and_video_in_the_current_account() {
        let dir = scratch();
        let rows = [
            (
                "default",
                "false_1555@c.us_ABCDEFGHIJKLMNOP",
                "voice",
                "The ÁUDIO.\nNovo is ready.",
            ),
            (
                "default",
                "true_4444@g.us_ZYXWVUTSRQPONMLK",
                "video",
                "Watch this áudio. novo today.",
            ),
            (
                "default",
                "false_1555@c.us_CCCCCCCCCCCCCCCC",
                "voice",
                "This áudioX novo has different punctuation.",
            ),
            (
                "acct-1",
                "false_1555@c.us_DDDDDDDDDDDDDDDD",
                "voice",
                "Private áudio. novo",
            ),
        ];
        for (i, (account, id, media, text)) in rows.into_iter().enumerate() {
            let at_ms = i as u64 + 1;
            let note = NewNote {
                id: id.into(),
                at_ms,
                media,
            };
            claim(&dir, account, &note, at_ms, 1_000).unwrap();
            finish(&dir, account, id, text, at_ms, at_ms, at_ms).unwrap();
        }
        claim(
            &dir,
            "default",
            &seed("false_1555@c.us_EEEEEEEEEEEEEEEE", 5),
            5,
            1_000,
        )
        .unwrap();
        let results = search(&dir, "default", " Áudio.   novo ").unwrap();
        assert!(!results.has_more);
        assert_eq!(results.hits.len(), 2);
        assert_eq!(results.hits[0].media, "video");
        assert_eq!(results.hits[0].chat, "4444@g.us");
        assert_eq!(results.hits[0].at_ms, 2);
        assert_eq!(results.hits[1].media, "voice");
        assert_eq!(results.hits[1].id, rows[0].1);
        assert_eq!(results.hits[1].before, "The ");
        assert_eq!(results.hits[1].matched, "ÁUDIO.\nNovo");
        assert_eq!(results.hits[1].after, " is ready.");
        assert_eq!(search(&dir, "acct-1", "áudio.").unwrap().hits.len(), 1);
        assert!(search(&dir, "acct-2", "novo").unwrap().hits.is_empty());
        assert!(!db_path(&dir, "acct-2").unwrap().exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_limits_matches_and_keeps_unicode_excerpt_boundaries() {
        let dir = scratch();
        let text = format!("{} açaí {}", "🎙".repeat(80), "🎞".repeat(120));
        for at in 1..=SEARCH_LIMIT as u64 + 1 {
            let id = format!("false_1555@c.us_{at:016}");
            claim(&dir, "default", &seed(&id, at), at, 1_000).unwrap();
            finish(&dir, "default", &id, &text, at, at, at).unwrap();
        }
        let results = search(&dir, "default", "AÇAÍ").unwrap();
        assert_eq!(results.hits.len(), SEARCH_LIMIT);
        assert!(results.has_more);
        let hit = &results.hits[0];
        assert_eq!(hit.at_ms, SEARCH_LIMIT as u64 + 1);
        assert!(hit.before.starts_with('…'));
        assert!(hit.after.ends_with('…'));
        assert_eq!(hit.before.chars().count(), 61);
        assert_eq!(hit.after.chars().count(), 101);
        assert_eq!(hit.matched, "açaí");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn notes_older_than_two_thousand_stay() {
        let dir = scratch();
        for n in 0..2_001 {
            let id = format!("false_1555@c.us_{n:016}");
            assert!(matches!(
                claim(&dir, "default", &seed(&id, n), n, 1_000).unwrap(),
                Claim::Owned(_)
            ));
            finish(&dir, "default", &id, "t", n, n, n).unwrap();
        }
        let oldest = load(&dir, "default", "false_1555@c.us_0000000000000000").unwrap();
        assert_eq!(oldest.unwrap().text, "t");
        let newest = load(&dir, "default", &format!("false_1555@c.us_{:016}", 2_000)).unwrap();
        assert!(newest.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn identical_tokens_in_different_directions_are_distinct_notes() {
        let dir = scratch();
        let first = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let second = "true_1555@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(first, 10), 1, 180_000).unwrap(),
            Claim::Owned(_)
        ));
        finish(&dir, "default", first, "hello", 10, 2, 1).unwrap();
        assert!(matches!(
            claim(&dir, "default", &seed(second, 10), 3, 180_000).unwrap(),
            Claim::Owned(3)
        ));
        assert!(finish(&dir, "default", second, "different", 10, 4, 3).unwrap());
        assert_eq!(load(&dir, "default", first).unwrap().unwrap().text, "hello");
        assert_eq!(
            load(&dir, "default", second).unwrap().unwrap().text,
            "different"
        );
        let conn = open_account(&dir, "default").unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM note", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn same_token_in_different_chats_and_group_participants_stays_separate() {
        let dir = scratch();
        let first = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let other = "false_1666@c.us_ABCDEFGHIJKLMNOP";
        let group_a = "false_123@g.us_ABCDEFGHIJKLMNOP_456@lid";
        let group_b = "false_123@g.us_ABCDEFGHIJKLMNOP_789@lid";
        for (at, id) in [first, other, group_a, group_b].into_iter().enumerate() {
            let generation = at as u64 + 1;
            assert!(matches!(
                claim(&dir, "default", &seed(id, generation), generation, 180_000).unwrap(),
                Claim::Owned(_)
            ));
            assert!(finish(&dir, "default", id, id, generation, generation, generation).unwrap());
        }
        for id in [first, other, group_a, group_b] {
            assert_eq!(load(&dir, "default", id).unwrap().unwrap().text, id);
        }
        assert!(save_summary(&dir, "default", first, first, "first summary", "model").unwrap());
        assert_eq!(
            load(&dir, "default", first)
                .unwrap()
                .unwrap()
                .summary
                .as_deref(),
            Some("first summary")
        );
        assert_eq!(load(&dir, "default", other).unwrap().unwrap().summary, None);
        let ambiguous = "false_123@g.us_ABCDEFGHIJKLMNOP";
        assert_eq!(
            load(&dir, "default", ambiguous).unwrap_err(),
            "ambiguous_message"
        );
        assert!(claim(&dir, "default", &seed(ambiguous, 10), 10, 180_000).is_err());
        let results = by_tokens(
            &dir,
            "default",
            &[
                first.into(),
                other.into(),
                group_a.into(),
                group_b.into(),
                ambiguous.into(),
            ],
        )
        .unwrap();
        assert_eq!(results.len(), 4);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn compatible_whatsapp_id_variants_share_the_same_note() {
        let dir = scratch();
        let outgoing = "true_1555@c.us_ABCDEFGHIJKLMNOP_out";
        let plain = "true_1555@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(outgoing, 1), 1, 180_000).unwrap(),
            Claim::Owned(1)
        ));
        assert!(finish(&dir, "default", outgoing, "outgoing", 1, 2, 1).unwrap());
        assert_eq!(
            load(&dir, "default", plain).unwrap().unwrap().text,
            "outgoing"
        );
        assert!(matches!(
            claim(&dir, "default", &seed(plain, 1), 3, 180_000).unwrap(),
            Claim::Ready(_)
        ));

        let full = "false_123@g.us_BBBBBBBBBBBBBBBB_456@lid";
        let short = "false_123@g.us_BBBBBBBBBBBBBBBB";
        assert!(matches!(
            claim(&dir, "default", &seed(full, 4), 4, 180_000).unwrap(),
            Claim::Owned(4)
        ));
        assert!(finish(&dir, "default", full, "group", 4, 5, 4).unwrap());
        assert_eq!(load(&dir, "default", short).unwrap().unwrap().text, "group");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_alias_claims_do_not_start_duplicate_transcriptions() {
        let dir = scratch();
        drop(open_account(&dir, "default").unwrap());
        let gate = std::sync::Arc::new(std::sync::Barrier::new(2));
        let handles: Vec<_> = [
            "false_123@g.us_BBBBBBBBBBBBBBBB_456@lid",
            "false_123@g.us_BBBBBBBBBBBBBBBB",
        ]
        .into_iter()
        .enumerate()
        .map(|(index, id)| {
            let dir = dir.clone();
            let gate = gate.clone();
            std::thread::spawn(move || {
                gate.wait();
                claim(&dir, "default", &seed(id, 1), index as u64 + 1, 180_000).unwrap()
            })
        })
        .collect();
        let claims: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect();
        assert_eq!(
            claims
                .iter()
                .filter(|claim| matches!(claim, Claim::Owned(_)))
                .count(),
            1
        );
        assert_eq!(
            claims
                .iter()
                .filter(|claim| matches!(claim, Claim::Busy))
                .count(),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_existing_token_keyed_database_migrates_without_losing_notes() {
        let dir = scratch();
        std::fs::create_dir_all(&dir).unwrap();
        let path = db_path(&dir, "default").unwrap();
        let old = Connection::open(&path).unwrap();
        let schema = SCHEMA.replacen(
            "storage_key TEXT PRIMARY KEY,\n  token TEXT NOT NULL,",
            "token TEXT PRIMARY KEY,",
            1,
        );
        old.execute_batch(&schema).unwrap();
        old.execute("INSERT INTO note(token,id,chat,from_me,state,text,at_ms,saved_ms,summary) VALUES(?1,?2,?3,0,'ready','preserved',1,2,'summary')",
            params!["ABCDEFGHIJKLMNOP", "false_1555@c.us_ABCDEFGHIJKLMNOP", "1555@c.us"]).unwrap();
        drop(old);
        let note = load(&dir, "default", "false_1555@c.us_ABCDEFGHIJKLMNOP")
            .unwrap()
            .unwrap();
        assert_eq!(note.text, "preserved");
        assert_eq!(note.summary.as_deref(), Some("summary"));
        let conn = open_account(&dir, "default").unwrap();
        assert_eq!(note_primary_key(&conn).unwrap(), "storage_key");
        drop(conn);
        let other = "false_1666@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(other, 3), 3, 180_000).unwrap(),
            Claim::Owned(3)
        ));
        assert!(finish(&dir, "default", other, "new", 3, 4, 3).unwrap());
        assert_eq!(
            load(&dir, "default", "false_1555@c.us_ABCDEFGHIJKLMNOP")
                .unwrap()
                .unwrap()
                .text,
            "preserved"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_empty_ready_note_can_be_claimed_again() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(id, 10), 1, 180_000).unwrap(),
            Claim::Owned(1)
        ));
        assert!(finish(&dir, "default", id, "  \n", 10, 2, 1).unwrap());
        assert!(matches!(
            claim(&dir, "default", &seed(id, 10), 3, 180_000).unwrap(),
            Claim::Owned(3)
        ));
        assert!(matches!(
            claim(&dir, "default", &seed(id, 10), 4, 180_000).unwrap(),
            Claim::Busy
        ));
        assert!(finish(&dir, "default", id, "recognized", 10, 5, 3).unwrap());
        assert!(
            matches!(claim(&dir, "default", &seed(id, 10), 6, 180_000).unwrap(), Claim::Ready(note) if note.text == "recognized")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_fresh_running_note_is_busy_and_a_stale_one_is_reclaimed() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(id, 1), 1_000, 180_000).unwrap(),
            Claim::Owned(_)
        ));
        assert!(matches!(
            claim(&dir, "default", &seed(id, 1), 2_000, 180_000).unwrap(),
            Claim::Busy
        ));
        assert!(matches!(
            claim(&dir, "default", &seed(id, 1), 1_000 + 180_000, 180_000).unwrap(),
            Claim::Owned(_)
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn restart_recovers_interrupted_claims_without_removing_saved_transcripts() {
        let dir = scratch();
        let pending = "false_1555@c.us_PENDING";
        let completed = "false_1555@c.us_COMPLETED";
        assert!(matches!(
            claim(&dir, "default", &seed(pending, 1), 10, 180_000).unwrap(),
            Claim::Owned(10)
        ));
        assert!(matches!(
            claim(&dir, "acct-1", &seed(completed, 1), 11, 180_000).unwrap(),
            Claim::Owned(11)
        ));
        assert!(finish(&dir, "acct-1", completed, "kept", 1, 12, 11).unwrap());

        recover_interrupted(&dir).unwrap();

        assert!(matches!(
            claim(&dir, "default", &seed(pending, 1), 20, 180_000).unwrap(),
            Claim::Owned(20)
        ));
        assert_eq!(
            load(&dir, "acct-1", completed).unwrap().unwrap().text,
            "kept"
        );
        // Recovery only runs at startup; fresh claims remain protected.
        assert!(matches!(
            claim(&dir, "default", &seed(pending, 1), 21, 180_000).unwrap(),
            Claim::Busy
        ));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_failed_note_keeps_its_error_until_it_is_tried_again() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let Claim::Owned(first) = claim(&dir, "default", &seed(id, 1), 1_000, 180_000).unwrap()
        else {
            panic!("first claim");
        };
        assert!(fail(&dir, "default", id, first, "fluidvoice_down").unwrap());
        // A restart only clears work that was cut off.
        recover_interrupted(&dir).unwrap();
        let note = read(&dir, "default", id).unwrap().unwrap();
        assert_eq!(
            (note.state.as_str(), note.text.as_str()),
            (FAILED, "fluidvoice_down")
        );
        assert!(by_chats(&dir, "default", &["1555@c.us".into()])
            .unwrap()
            .is_empty());
        assert!(search(&dir, "default", "fluidvoice")
            .unwrap()
            .hits
            .is_empty());
        let Claim::Owned(second) = claim(&dir, "default", &seed(id, 1), 1_001, 180_000).unwrap()
        else {
            panic!("a retry takes the note at once");
        };
        assert!(load(&dir, "default", id).unwrap().unwrap().text.is_empty());
        assert!(finish(&dir, "default", id, "words", 1, 1_002, second).unwrap());
        assert_eq!(load(&dir, "default", id).unwrap().unwrap().text, "words");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_failures_are_counted_once_per_series_and_cleared_by_success() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let attempt = |tried: bool, at: u64| {
            let Claim::Owned(own) = claim(&dir, "default", &seed(id, 1), at, 180_000).unwrap()
            else {
                panic!("claim");
            };
            assert!(fail(&dir, "default", id, own, "x").unwrap());
            record_local_failure(&dir, "default", id, tried, at).unwrap();
            local_failures(&dir, "default", id).unwrap().count
        };
        assert_eq!(attempt(false, 1_000), 0, "the app was closed");
        assert_eq!(attempt(true, 2_000), 1);
        assert_eq!(attempt(true, 60_000), 1, "the same series");
        assert_eq!(attempt(false, 900_000), 1);
        assert_eq!(attempt(true, 900_000 + FAILURE_SERIES_MS), 2);
        let at = 2_000_000;
        assert!(matches!(
            claim(&dir, "default", &seed(id, 1), at, 180_000).unwrap(),
            Claim::Owned(_)
        ));
        assert!(finish(&dir, "default", id, "words", 1, at, at).unwrap());
        assert_eq!(
            local_failures(&dir, "default", id).unwrap(),
            Failures::default()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_late_failure_does_not_drop_the_replacement_claim() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let Claim::Owned(first) = claim(&dir, "default", &seed(id, 1), 1_000, 180_000).unwrap()
        else {
            panic!("first claim");
        };
        let Claim::Owned(second) =
            claim(&dir, "default", &seed(id, 1), 1_000 + 180_000, 180_000).unwrap()
        else {
            panic!("second claim");
        };
        assert!(!fail(&dir, "default", id, first, "cloud_down").unwrap());
        assert!(!finish(&dir, "default", id, "stale", 1, 9, first).unwrap());
        let note = load(&dir, "default", id).unwrap().unwrap();
        assert_eq!(note.state, "running");
        assert_eq!(note.claimed_ms, second);
        assert!(finish(&dir, "default", id, "kept", 1, 10, second).unwrap());
        assert_eq!(load(&dir, "default", id).unwrap().unwrap().text, "kept");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_chat_search_adopts_imported_notes_before_the_account_file_exists() {
        let dir = scratch();
        let json = dir.join("voice-transcripts.json");
        std::fs::write(
            &json,
            br#"{"items":{"false_1555@c.us_ABCDEFGHIJKLMNOP":{"text":"the gate code","at":20},"false_9999@c.us_BBBBBBBBBBBBBBBB":{"text":"other chat","at":30}}}"#,
        )
        .unwrap();
        import_legacy(&dir, &json, &dir.join("voice-transcripts.imported")).unwrap();
        let notes = by_chats(&dir, "default", &["1555@c.us".into()]).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].text, "the gate code");
        let again = by_chats(&dir, "default", &["1555@c.us".into()]).unwrap();
        assert_eq!(again.len(), 1);
        let conn = open_path(&legacy_path(&dir)).unwrap();
        assert!(load_token(&conn, "ABCDEFGHIJKLMNOP").unwrap().is_none());
        assert!(load_token(&conn, "BBBBBBBBBBBBBBBB").unwrap().is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chats_come_back_in_message_order() {
        let dir = scratch();
        let later = "false_1555@c.us_BBBBBBBBBBBBBBBB";
        let earlier = "false_1555@c.us_AAAAAAAAAAAAAAAA";
        claim(&dir, "default", &seed(later, 300), 1, 1_000).unwrap();
        finish(&dir, "default", later, "later", 300, 1, 1).unwrap();
        claim(&dir, "default", &seed(earlier, 100), 2, 1_000).unwrap();
        finish(&dir, "default", earlier, "earlier", 100, 2, 2).unwrap();
        let notes = by_chats(&dir, "default", &["1555@c.us".into()]).unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0].text, "earlier");
        assert_eq!(notes[1].text, "later");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_import_keeps_every_note_and_the_opener_takes_it() {
        let dir = scratch();
        let mut items = serde_json::Map::new();
        for n in 0..2_001 {
            items.insert(
                format!("false_1555@c.us_{n:016}"),
                serde_json::json!({ "text": format!("t{n}"), "at": n }),
            );
        }
        let json = dir.join("voice-transcripts.json");
        std::fs::write(
            &json,
            serde_json::to_vec(&serde_json::json!({ "items": items })).unwrap(),
        )
        .unwrap();
        let marker = dir.join("voice-transcripts.imported");
        import_legacy(&dir, &json, &marker).unwrap();
        assert!(marker.exists());
        import_legacy(&dir, &json, &marker).unwrap();
        let conn = open_path(&legacy_path(&dir)).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM note", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2_001);
        let oldest = load_token(&conn, "0000000000000000").unwrap().unwrap();
        assert_eq!(oldest.text, "t0");
        drop(conn);
        let taken = read(&dir, "default", "false_1555@c.us_0000000000000000")
            .unwrap()
            .unwrap();
        assert_eq!(taken.text, "t0");
        let conn = open_path(&legacy_path(&dir)).unwrap();
        assert!(load_token(&conn, "0000000000000000").unwrap().is_none());
        let again = load(&dir, "default", "false_1555@c.us_0000000000000000")
            .unwrap()
            .unwrap();
        assert_eq!(again.text, "t0");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn secondary_login_cannot_adopt_shared_legacy_transcripts() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let json = dir.join("old.json");
        std::fs::write(
            &json,
            serde_json::to_vec(&serde_json::json!({
                "items": { id: { "text": "legacy", "at": 1 } }
            }))
            .unwrap(),
        )
        .unwrap();
        import_legacy(&dir, &json, &dir.join("imported")).unwrap();
        let first = storage_for_identity(&dir, "default", [1; 32]).unwrap();
        let second = storage_for_identity(&dir, "default", [2; 32]).unwrap();
        assert!(read(&dir, &second, id).unwrap().is_none());
        assert!(by_chats(&dir, &second, &["1555@c.us".into()])
            .unwrap()
            .is_empty());
        assert_eq!(read(&dir, &first, id).unwrap().unwrap().text, "legacy");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn removing_an_account_removes_its_database() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        claim(&dir, "acct-3", &seed(id, 1), 1, 1_000).unwrap();
        finish(&dir, "acct-3", id, "t", 1, 1, 1).unwrap();
        let path = db_path(&dir, "acct-3").unwrap();
        assert!(path.exists());
        remove_account(&dir, "acct-3").unwrap();
        assert!(!path.exists());
        assert!(remove_account(&dir, "../default").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
