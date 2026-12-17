//! Permanent voice and video transcripts, one SQLite file per WhatsApp account.
//!
//! Notes live in `app_data_dir/transcripts/<account-id>.sqlite`, beside that
//! account's profile. A row is never pruned. Lookup reads one row. A second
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
use std::time::Duration;

pub const LEGACY_JSON: &str = "voice-transcripts.json";
pub const LEGACY_MARKER: &str = "voice-transcripts.imported";

const LEGACY_DB: &str = "legacy.sqlite";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS note (
  token TEXT PRIMARY KEY,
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
";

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

fn db_path(dir: &Path, account: &str) -> Result<PathBuf, String> {
    if !crate::todo::valid_account_id(account) {
        return Err("bad_account".into());
    }
    Ok(dir.join(format!("{account}.sqlite")))
}

fn legacy_path(dir: &Path) -> PathBuf {
    dir.join(LEGACY_DB)
}

fn open_path(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let conn = Connection::open(path).map_err(|err| err.to_string())?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|err| err.to_string())?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|err| err.to_string())?;
    conn.execute_batch(SCHEMA).map_err(|err| err.to_string())?;
    Ok(conn)
}

fn open_account(dir: &Path, account: &str) -> Result<Connection, String> {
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
        open_path(&path)?
            .execute("DELETE FROM note WHERE state = 'running'", [])
            .map_err(|err| err.to_string())?;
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

fn load_token(conn: &Connection, token: &str) -> Result<Option<Note>, String> {
    conn.query_row(
        &(select_from("note") + " WHERE token = ?1"),
        [token],
        map_note,
    )
    .optional()
    .map_err(|err| err.to_string())
}

fn load_id(conn: &Connection, id: &str) -> Result<Option<Note>, String> {
    conn.query_row(&(select_from("note") + " WHERE id = ?1"), [id], map_note)
        .optional()
        .map_err(|err| err.to_string())
}

fn load_conn(conn: &Connection, id: &str) -> Result<Option<Note>, String> {
    let parsed = crate::todo::message_token(id);
    let token = if parsed.is_empty() {
        id
    } else {
        parsed.as_str()
    };
    if !token.is_empty() {
        if let Some(note) = load_token(conn, token)? {
            return Ok(Some(note));
        }
    }
    if !id.is_empty() && id != token {
        return load_id(conn, id);
    }
    Ok(None)
}

/// The account file only. Does not create a row and does not read the legacy file.
pub fn load(dir: &Path, account: &str, id: &str) -> Result<Option<Note>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(None);
    }
    load_conn(&open_path(&path)?, id)
}

fn adopt(conn: &Connection, legacy: &Path, id: &str) -> Result<Option<Note>, String> {
    if !legacy.exists() {
        return Ok(None);
    }
    conn.execute(
        "ATTACH DATABASE ?1 AS legacy",
        [legacy.to_string_lossy().as_ref()],
    )
    .map_err(|err| err.to_string())?;
    let detach = Detach(conn);
    let parsed = crate::todo::message_token(id);
    let token = if parsed.is_empty() {
        id.to_string()
    } else {
        parsed
    };
    let note = if token.is_empty() {
        None
    } else {
        conn.query_row(
            &(select_from("legacy.note") + " WHERE token = ?1"),
            [&token],
            map_note,
        )
        .optional()
        .map_err(|err| err.to_string())?
    };
    let note = match note {
        Some(note) => Some(note),
        None if !id.is_empty() => conn
            .query_row(
                &(select_from("legacy.note") + " WHERE id = ?1"),
                [id],
                map_note,
            )
            .optional()
            .map_err(|err| err.to_string())?,
        None => None,
    };
    let Some(note) = note else {
        drop(detach);
        return Ok(None);
    };
    conn.execute(
        "INSERT OR REPLACE INTO note (
            token, id, chat, from_me, state, text, at_ms, saved_ms,
            translation, translation_key, summary, summary_key, claimed_ms, media, translation_claim_ms
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,0)",
        params![
            note.token,
            note.id,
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
    conn.execute("DELETE FROM legacy.note WHERE token = ?1", [&note.token])
        .map_err(|err| err.to_string())?;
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
    let conn = open_account(dir, account)?;
    adopt(&conn, &legacy_path(dir), id)
}

pub fn claim(
    dir: &Path,
    account: &str,
    seed: &NewNote,
    now: u64,
    stale_ms: u64,
) -> Result<Claim, String> {
    let token = token_of(&seed.id)?;
    let chat = crate::todo::chat_from_compound(&seed.id).unwrap_or_default();
    let from_me = seed.id.starts_with("true_") as i64;
    let conn = open_account(dir, account)?;
    let inserted = conn
        .execute(
            "INSERT INTO note (
                token, id, chat, from_me, state, text, at_ms, saved_ms, claimed_ms, media
             ) VALUES (?1,?2,?3,?4,'running','',?5,?6,?6,?7)
             ON CONFLICT(token) DO NOTHING",
            params![token, seed.id, chat, from_me, seed.at_ms, now, seed.media],
        )
        .map_err(|err| err.to_string())?;
    if inserted == 1 {
        return Ok(Claim::Owned(now));
    }
    let Some(note) = load_token(&conn, &token)? else {
        return Err("claim".into());
    };
    if note.state == "ready" {
        if note.text.trim().is_empty() {
            let updated = conn
                .execute(
                    "UPDATE note SET state = 'running', claimed_ms = ?1, id = ?2
                     WHERE token = ?3 AND state = 'ready' AND text = ?4",
                    params![now, seed.id, token, note.text],
                )
                .map_err(|err| err.to_string())?;
            if updated == 1 {
                return Ok(Claim::Owned(now));
            }
            return Ok(Claim::Busy);
        }
        return Ok(Claim::Ready(Box::new(note)));
    }
    if now.saturating_sub(note.claimed_ms) >= stale_ms {
        let updated = conn
            .execute(
                "UPDATE note SET claimed_ms = ?1, id = ?2
                 WHERE token = ?3 AND state = 'running' AND claimed_ms = ?4",
                params![now, seed.id, token, note.claimed_ms],
            )
            .map_err(|err| err.to_string())?;
        if updated == 1 {
            return Ok(Claim::Owned(now));
        }
        if let Some(note) = load_token(&conn, &token)? {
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
    let token = token_of(id)?;
    let at = if at_ms == 0 { now } else { at_ms };
    let conn = open_account(dir, account)?;
    let updated = conn
        .execute(
            "UPDATE note SET state = 'ready', text = ?1, at_ms = ?2, saved_ms = ?3, claimed_ms = ?3
             WHERE token = ?4 AND state = 'running' AND claimed_ms = ?5",
            params![text, at, now, token, generation],
        )
        .map_err(|err| err.to_string())?;
    Ok(updated == 1)
}

pub fn release(dir: &Path, account: &str, id: &str, generation: u64) -> Result<bool, String> {
    let token = token_of(id)?;
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(false);
    }
    let conn = open_path(&path)?;
    let updated = conn
        .execute(
            "DELETE FROM note WHERE token = ?1 AND state = 'running' AND claimed_ms = ?2",
            params![token, generation],
        )
        .map_err(|err| err.to_string())?;
    Ok(updated == 1)
}

pub fn save_summary(
    dir: &Path,
    account: &str,
    id: &str,
    summary: &str,
    key: &str,
) -> Result<(), String> {
    let token = token_of(id)?;
    let conn = open_account(dir, account)?;
    conn.execute(
        "UPDATE note SET summary = ?1, summary_key = ?2 WHERE token = ?3 AND state = 'ready'",
        params![summary, key, token],
    )
    .map_err(|err| err.to_string())?;
    Ok(())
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
) -> Result<bool, String> {
    let conn = open_account(dir, account)?;
    let token = token_of(id)?;
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM auto_translate_job WHERE chat = ?1 AND token = ?2 AND generation = ?3 AND source_hash = ?4 AND state = 'done')",
        params![chat, token, generation, source_hash],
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
) -> Result<Option<String>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(None);
    }
    let conn = open_path(&path)?;
    let (token, alternate) = translation_tokens(id)?;
    conn.query_row(
        "SELECT translation FROM message_translation WHERE chat = ?1 AND (token = ?2 OR token = ?3) AND source_hash = ?4 ORDER BY token = ?2 DESC LIMIT 1",
        params![chat, token, alternate, source_hash],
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
) -> Result<BTreeMap<String, String>, String> {
    let path = db_path(dir, account)?;
    if !path.exists() {
        return Ok(BTreeMap::new());
    }
    let conn = open_path(&path)?;
    let mut stmt = conn
        .prepare("SELECT translation FROM message_translation WHERE chat = ?1 AND (token = ?2 OR token = ?3) ORDER BY token = ?2 DESC LIMIT 1")
        .map_err(|err| err.to_string())?;
    let mut found = BTreeMap::new();
    for id in ids {
        let (token, alternate) = translation_tokens(id)?;
        let translation: Option<String> = stmt
            .query_row(params![chat, token, alternate], |row| row.get(0))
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
    if chats.is_empty() || !legacy.exists() {
        return Ok(());
    }
    let conn = open_account(dir, account)?;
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
    if path.exists() {
        let conn = open_path(&path)?;
        let tokens: Vec<String> = ids
            .iter()
            .filter_map(|id| {
                let token = crate::todo::message_token(id);
                if token.is_empty() {
                    None
                } else {
                    Some(token)
                }
            })
            .collect();
        for chunk in tokens.chunks(200) {
            let mut sql = select_from("note");
            sql.push_str(" WHERE token IN (");
            for index in 0..chunk.len() {
                if index > 0 {
                    sql.push(',');
                }
                sql.push('?');
            }
            sql.push(')');
            let mut stmt = conn.prepare(&sql).map_err(|err| err.to_string())?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(chunk.iter()), map_note)
                .map_err(|err| err.to_string())?;
            for row in rows {
                let note = row.map_err(|err| err.to_string())?;
                seen.insert(note.token.clone());
                notes.push(note);
            }
        }
    }
    for id in ids {
        let token = crate::todo::message_token(id);
        if token.is_empty() || seen.contains(&token) {
            continue;
        }
        if let Some(note) = read(dir, account, id)? {
            seen.insert(note.token.clone());
            notes.push(note);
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

pub fn remove_account(dir: &Path, account: &str) {
    let Ok(path) = db_path(dir, account) else {
        return;
    };
    let _ = std::fs::remove_file(&path);
    for suffix in ["-wal", "-shm"] {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(name));
    }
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
                token, id, chat, from_me, state, text, at_ms, saved_ms,
                translation, translation_key, summary, summary_key, claimed_ms, media
             ) VALUES (?1,?2,?3,?4,'ready',?5,?6,?6,?7,?8,?9,?10,?6,'voice')
             ON CONFLICT(token) DO UPDATE SET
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
            !auto_translation_done(&dir, "default", chat, id, state.generation, "a").unwrap(),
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
        assert!(auto_translation_done(&dir, "default", chat, id, state.generation, "a").unwrap());
        assert!(
            !auto_translation_done(&dir, "default", chat, id, state.generation, "changed").unwrap(),
            "edited text must not reuse a completed result"
        );
        assert!(
            !auto_translation_done(&dir, "default", chat, id, state.generation + 1, "a").unwrap(),
            "a different generation must not reuse a completed job"
        );
        assert!(
            !claim_auto_translation(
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
            "changing target does not retranslate a completed message"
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
            !auto_translation_done(&dir, "default", chat, id, state.generation, "a").unwrap(),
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
        assert!(!auto_translation_done(&dir, "default", chat, id, state.generation, "a").unwrap());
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
            auto_translation_done(&dir, "default", chat, id, state.generation, "a").unwrap(),
            "a completed no-translation decision is cacheable"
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
        let found = message_translations(&dir, "default", chat, &[row_id.to_string()]).unwrap();
        assert_eq!(
            found.get("ABCDEFGHIJKLMNOP").map(String::as_str),
            Some("Hello")
        );
        assert_eq!(
            source_matched_translation(&dir, "default", chat, row_id, "hash")
                .unwrap()
                .as_deref(),
            Some("Hello")
        );
        assert!(
            source_matched_translation(&dir, "default", chat, row_id, "changed")
                .unwrap()
                .is_none()
        );
        assert!(message_translations(
            &dir,
            "default",
            chat,
            &["false_1555@c.us_ABCDEFGHIJKLMNOP".to_string()]
        )
        .unwrap()
        .is_empty());
        save_message_translation(
            &dir, "default", chat, row_id, "new-hash", "English", "Updated",
        )
        .unwrap();
        assert_eq!(
            source_matched_translation(&dir, "default", chat, old_id, "new-hash")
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
            source_matched_translation(&dir, "default", "1555@c.us", id, "hash")
                .unwrap()
                .as_deref(),
            Some("Hello")
        );
        assert!(
            source_matched_translation(&dir, "default", "1555@c.us", id, "edited")
                .unwrap()
                .is_none()
        );
        assert!(
            source_matched_translation(&dir, "acct-1", "1555@c.us", id, "hash")
                .unwrap()
                .is_none()
        );
        assert!(
            source_matched_translation(&dir, "default", "1666@c.us", id, "hash")
                .unwrap()
                .is_none()
        );
        assert_eq!(
            message_translations(&dir, "default", "1555@c.us", &ids)
                .unwrap()
                .get("ABCDEFGHIJKLMNOP")
                .map(String::as_str),
            Some("Hello")
        );
        assert!(message_translations(&dir, "default", "1666@c.us", &ids)
            .unwrap()
            .is_empty());
        assert!(message_translations(&dir, "acct-1", "1555@c.us", &ids)
            .unwrap()
            .is_empty());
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
    fn the_same_token_is_one_row_and_a_fresh_claim_does_not_own_it() {
        let dir = scratch();
        let first = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        let second = "true_1555@c.us_ABCDEFGHIJKLMNOP";
        assert!(matches!(
            claim(&dir, "default", &seed(first, 10), 1, 180_000).unwrap(),
            Claim::Owned(_)
        ));
        finish(&dir, "default", first, "hello", 10, 2, 1).unwrap();
        match claim(&dir, "default", &seed(second, 10), 3, 180_000).unwrap() {
            Claim::Ready(note) => {
                assert_eq!(note.text, "hello");
                assert_eq!(note.token, "ABCDEFGHIJKLMNOP");
            }
            other => panic!("expected the stored note, got {}", claim_name(&other)),
        }
        let conn = open_account(&dir, "default").unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM note", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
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
        assert!(!release(&dir, "default", id, first).unwrap());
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
    fn removing_an_account_removes_its_database() {
        let dir = scratch();
        let id = "false_1555@c.us_ABCDEFGHIJKLMNOP";
        claim(&dir, "acct-3", &seed(id, 1), 1, 1_000).unwrap();
        finish(&dir, "acct-3", id, "t", 1, 1, 1).unwrap();
        let path = db_path(&dir, "acct-3").unwrap();
        assert!(path.exists());
        remove_account(&dir, "acct-3");
        assert!(!path.exists());
        remove_account(&dir, "../default");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn claim_name(claim: &Claim) -> &'static str {
        match claim {
            Claim::Owned(_) => "owned",
            Claim::Ready(_) => "ready",
            Claim::Busy => "busy",
        }
    }
}
