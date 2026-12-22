use super::calendar::{Calendar, Repeat};
use super::new_id;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

/// Leaves out schedules saved under a number the profile no longer reports.
/// They are kept, and come back if that number is linked again.
macro_rules! linked_only {
    () => {
        "NOT EXISTS(SELECT 1 FROM linked l WHERE l.profile=s.profile AND l.identity<>s.identity)"
    };
}

const SCHEMA: &str = "
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS schedule (
    id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    identity TEXT NOT NULL,
    revision INTEGER NOT NULL,
    chat_id TEXT NOT NULL,
    chat_name TEXT NOT NULL,
    text TEXT NOT NULL,
    local_at TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    repeat TEXT,
    next_due INTEGER,
    next_index INTEGER NOT NULL,
    successful INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedule_deadline ON schedule(next_due) WHERE next_due IS NOT NULL;
CREATE INDEX IF NOT EXISTS schedule_profile ON schedule(profile, identity);
CREATE TABLE IF NOT EXISTS linked (
    profile TEXT PRIMARY KEY,
    identity TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schedule_source_history (
    schedule_id TEXT PRIMARY KEY,
    profile TEXT NOT NULL,
    identity TEXT NOT NULL,
    message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS schedule_source_history_profile ON schedule_source_history(profile);
CREATE TABLE IF NOT EXISTS schedule_source_handled (
    schedule_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    identity TEXT NOT NULL,
    message TEXT NOT NULL,
    PRIMARY KEY (schedule_id, message)
);
CREATE INDEX IF NOT EXISTS schedule_source_handled_profile ON schedule_source_handled(profile);
CREATE TABLE IF NOT EXISTS schedule_source (
    schedule_id TEXT PRIMARY KEY REFERENCES schedule(id) ON DELETE CASCADE,
    message TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS file (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    mode TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schedule_file (
    schedule_id TEXT NOT NULL REFERENCES schedule(id) ON DELETE CASCADE,
    file_id TEXT NOT NULL REFERENCES file(id),
    position INTEGER NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (schedule_id, position)
);
CREATE INDEX IF NOT EXISTS schedule_file_attachment ON schedule_file(file_id);
CREATE TABLE IF NOT EXISTS occurrence (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL REFERENCES schedule(id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL,
    chat_name TEXT NOT NULL,
    text TEXT NOT NULL,
    due INTEGER NOT NULL,
    approved_at INTEGER,
    state TEXT NOT NULL CHECK (state IN ('missed','queued','sending','failed','uncertain'))
);
CREATE INDEX IF NOT EXISTS occurrence_schedule ON occurrence(schedule_id, state);
CREATE TABLE IF NOT EXISTS occurrence_source (
    occurrence_id TEXT PRIMARY KEY REFERENCES occurrence(id) ON DELETE CASCADE,
    message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS occurrence_state ON occurrence(state, due);
CREATE TABLE IF NOT EXISTS part (
    occurrence_id TEXT NOT NULL REFERENCES occurrence(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    file_id TEXT REFERENCES file(id),
    caption TEXT NOT NULL DEFAULT '',
    message_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','inflight','acked','failed','unknown')),
    checks INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (occurrence_id, position)
);
CREATE INDEX IF NOT EXISTS part_attachment ON part(file_id) WHERE file_id IS NOT NULL;
";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FileInput {
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub mode: Mode,
    #[serde(default)]
    pub caption: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Image,
    Video,
    Document,
    Voice,
}

#[derive(Clone, Debug, Serialize)]
pub struct Attachment {
    pub id: String,
    #[serde(flatten)]
    pub file: FileInput,
}

#[derive(Deserialize)]
pub struct SaveInput {
    pub id: Option<String>,
    pub revision: Option<u32>,
    pub chat_id: String,
    pub chat_name: String,
    pub text: String,
    pub local_at: String,
    pub time_zone: String,
    pub repeat: Option<Repeat>,
    pub stage_id: Option<String>,
    pub keep_attachment_ids: Vec<String>,
    pub first_caption: Option<String>,
    #[serde(default)]
    pub addressed_message: Option<crate::todo::TodoMessageRef>,
}

#[derive(Debug, Serialize)]
pub struct Schedule {
    pub id: String,
    pub revision: u32,
    pub chat_id: String,
    pub chat_name: String,
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub local_at: String,
    pub time_zone: String,
    pub repeat: Option<Repeat>,
    pub next_due_ms: Option<i64>,
    pub successful_sends: u32,
    pub addressed_message: Option<crate::todo::TodoMessageRef>,
}

#[derive(Serialize)]
pub struct Review {
    pub occurrence_id: String,
    pub schedule_id: String,
    pub chat_id: String,
    pub chat_name: String,
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub due_ms: i64,
    pub state: String,
    /// The zone saved with the schedule, so a missed time is not shown in
    /// whatever zone the computer happens to use now.
    pub time_zone: String,
    /// Automatic delivery lookups already made for this occurrence. Once the
    /// limit is reached an uncertain send offers Retry, with a warning that
    /// the message may already have arrived.
    pub checks: u32,
}

/// Automatic lookups made for one occurrence before an uncertain send offers
/// an explicit retry.
const MAX_LOOKUPS: u32 = 4;

#[derive(Serialize)]
pub struct PendingAccount {
    pub account_id: String,
    pub count: u32,
}

#[derive(Clone)]
pub struct Candidate {
    pub occurrence_id: String,
    pub schedule_id: String,
    pub account: String,
    pub identity: String,
    pub chat_id: String,
    pub text: String,
    pub position: u32,
    pub attachment: Option<Attachment>,
    pub message_id: Option<String>,
    pub reconciliation: bool,
    pub due_ms: i64,
    pub approved_at: Option<i64>,
    pub partially_sent: bool,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Sent,
    Rejected,
    Unknown,
    Unavailable,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Send,
    Skip,
    Retry,
}

pub struct Store {
    pub db: Connection,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, String> {
        let db = Connection::open(path).map_err(db_error)?;
        db.busy_timeout(Duration::from_secs(3)).map_err(db_error)?;
        db.pragma_update(None, "journal_mode", "WAL")
            .map_err(db_error)?;
        db.pragma_update(None, "synchronous", "FULL")
            .map_err(db_error)?;
        let had_occurrence_sources: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='occurrence_source')", [], |row| row.get(0)).map_err(db_error)?;
        db.execute_batch(SCHEMA).map_err(db_error)?;
        if !had_occurrence_sources {
            db.execute("INSERT OR IGNORE INTO occurrence_source (occurrence_id,message) SELECT o.id,src.message FROM occurrence o JOIN schedule_source src ON src.schedule_id=o.schedule_id", []).map_err(db_error)?;
        }
        let mut store = Self { db };
        store.db.execute("INSERT OR IGNORE INTO schedule_source_handled (schedule_id,profile,identity,message) SELECT schedule_id,profile,identity,message FROM schedule_source_history", []).map_err(db_error)?;
        store.migrate_captions()?;
        store.migrate_checks()?;
        store.restore()?;
        Ok(store)
    }

    fn migrate_checks(&mut self) -> Result<(), String> {
        // Databases created before delivery lookups were retried have no
        // counter, so an uncertain part could never leave review.
        let legacy: bool = self
            .db
            .query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('part') WHERE name='checks')",
                [],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if !legacy {
            return Ok(());
        }
        self.db
            .execute_batch("ALTER TABLE part ADD COLUMN checks INTEGER NOT NULL DEFAULT 0")
            .map_err(db_error)
    }

    fn migrate_captions(&mut self) -> Result<(), String> {
        // Initial development builds stored one caption with the file bytes.
        let legacy: bool = self
            .db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('file') WHERE name='caption')",
                [],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if !legacy {
            return Ok(());
        }
        let tx = self.db.transaction().map_err(db_error)?;
        tx.execute_batch(
            "ALTER TABLE schedule_file ADD COLUMN caption TEXT NOT NULL DEFAULT '';
             ALTER TABLE part ADD COLUMN caption TEXT NOT NULL DEFAULT '';
             UPDATE schedule_file SET caption=(SELECT caption FROM file WHERE id=schedule_file.file_id);
             UPDATE part SET caption=(SELECT caption FROM file WHERE id=part.file_id) WHERE file_id IS NOT NULL;
             ALTER TABLE file DROP COLUMN caption;",
        ).map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    fn restore(&mut self) -> Result<(), String> {
        let tx = self.db.transaction().map_err(db_error)?;
        tx.execute_batch(
            "UPDATE part SET state = CASE WHEN message_id IS NULL THEN 'pending' ELSE 'unknown' END
             WHERE state = 'inflight';
             UPDATE occurrence SET state = CASE
                WHEN EXISTS(SELECT 1 FROM part WHERE occurrence_id = occurrence.id AND state='unknown')
                THEN 'uncertain'
                WHEN EXISTS(SELECT 1 FROM part WHERE occurrence_id = occurrence.id AND state='acked')
                THEN 'failed'
                ELSE 'missed' END
             WHERE state IN ('queued','sending');
             DELETE FROM occurrence AS older WHERE state='missed' AND EXISTS(
                 SELECT 1 FROM occurrence AS newer WHERE newer.schedule_id=older.schedule_id
                 AND newer.state='missed' AND (newer.due,newer.rowid)>(older.due,older.rowid)
             );",
        ).map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    pub fn save(
        &mut self,
        account: &str,
        identity: &str,
        input: &SaveInput,
        new_attachments: &[Attachment],
        now: i64,
    ) -> Result<(), String> {
        let calendar = Calendar::new(&input.local_at, &input.time_zone, input.repeat.as_ref())?;
        let first_due = calendar.due(0).ok_or("invalid_date")?;
        let tx = self.db.transaction().map_err(db_error)?;
        let (id, revision, next_index, next_due) = if let Some(id) = &input.id {
            let old = lookup(&tx, account, identity, id)?;
            if Some(old.revision) != input.revision || old.next_due_ms.is_none() {
                return Err("schedule_changed".into());
            }
            if old.next_due_ms.is_some_and(|due| due <= now) {
                return Err("schedule_changed".into());
            }
            if old.chat_id != input.chat_id {
                return Err("invalid_chat".into());
            }
            let old_index = tx
                .query_row("SELECT next_index FROM schedule WHERE id=?", [id], |row| {
                    row.get(0)
                })
                .map_err(db_error)?;
            // A series that has already started keeps its original date, so
            // editing only the clock time or the zone must not be rejected for
            // an anchor in the past. The next occurrence is then the first one
            // after now at the new wall time.
            let restarted = old.local_at != input.local_at && first_due > now;
            let same_clock = clock(&old.local_at) == clock(&input.local_at);
            let (index, due) = if restarted {
                (0, Some(first_due))
            } else if same_repeat(old.repeat.as_ref(), input.repeat.as_ref()) {
                let index = calendar.latest_due(0, now).map_or(0, |last| last + 1);
                let index = if same_clock && old.time_zone == input.time_zone {
                    index.max(old_index)
                } else {
                    index
                };
                (index, calendar.due(index))
            } else if first_due > now {
                (0, Some(first_due))
            } else {
                return Err("date_in_past".into());
            };
            if due.is_none() {
                return Err("date_in_past".into());
            }
            if let Some(limit) = input.repeat.as_ref().and_then(|repeat| repeat.max_sends) {
                if old.successful_sends >= limit
                    || old
                        .successful_sends
                        .saturating_add(reserved_sends(&tx, id)?)
                        > limit
                {
                    return Err("invalid_repeat".into());
                }
            }
            (id.clone(), old.revision + 1, index, due)
        } else {
            if first_due <= now {
                return Err("date_in_past".into());
            }
            if input.revision.is_some() || !input.keep_attachment_ids.is_empty() {
                return Err("invalid_schedule".into());
            }
            (new_id()?, 1, 0, Some(first_due))
        };
        let repeat = input
            .repeat
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "invalid_repeat")?;

        let mut old_files = attachments_for_schedule(&tx, &id)?;
        let mut files = Vec::new();
        for keep in &input.keep_attachment_ids {
            let position = old_files
                .iter()
                .position(|file| &file.id == keep)
                .ok_or("invalid_attachment")?;
            files.push(old_files.remove(position));
        }
        if let Some(caption) = &input.first_caption {
            if input.stage_id.is_some()
                || !new_attachments.is_empty()
                || caption.len() > super::MAX_TEXT
            {
                return Err("invalid_caption".into());
            }
            files
                .first_mut()
                .ok_or("invalid_caption")?
                .file
                .caption
                .clone_from(caption);
        }
        files.extend_from_slice(new_attachments);
        if files
            .iter()
            .any(|file| matches!(file.file.mode, Mode::Voice))
            && (files.len() != 1
                || !input.text.is_empty()
                || files.iter().any(|file| !file.file.caption.is_empty()))
        {
            return Err("invalid_voice_message".into());
        }
        if files.is_empty() && input.text.trim().is_empty() {
            return Err("empty_message".into());
        }
        if !files.is_empty() && !input.text.is_empty() {
            return Err("invalid_caption".into());
        }
        if files.len() > super::MAX_FILES
            || files.iter().map(|file| file.file.size).sum::<u64>() > super::MAX_TOTAL
        {
            return Err("attachments_too_large".into());
        }

        tx.execute(
            "INSERT INTO schedule (id,profile,identity,revision,chat_id,chat_name,text,local_at,time_zone,repeat,next_due,next_index,successful)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0)
             ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,chat_name=excluded.chat_name,
                text=excluded.text,local_at=excluded.local_at,time_zone=excluded.time_zone,repeat=excluded.repeat,
                next_due=excluded.next_due,next_index=excluded.next_index",
            params![id, account, identity, revision, input.chat_id, input.chat_name, input.text,
                input.local_at, input.time_zone, repeat, next_due, next_index],
        ).map_err(db_error)?;
        tx.execute("DELETE FROM schedule_source WHERE schedule_id=?", [&id])
            .map_err(db_error)?;
        if let Some(message) = &input.addressed_message {
            let encoded = serde_json::to_string(message).map_err(|_| "invalid_message")?;
            tx.execute(
                "INSERT INTO schedule_source (schedule_id,message) VALUES (?,?)",
                params![id, encoded],
            )
            .map_err(db_error)?;
        }
        tx.execute("DELETE FROM schedule_file WHERE schedule_id=?", [&id])
            .map_err(db_error)?;
        for attachment in new_attachments {
            let file = &attachment.file;
            tx.execute(
                "INSERT INTO file (id,name,mime,size,mode) VALUES (?,?,?,?,?)",
                params![
                    attachment.id,
                    file.name,
                    file.mime,
                    file.size,
                    file.mode.as_str()
                ],
            )
            .map_err(db_error)?;
        }
        for (position, attachment) in files.iter().enumerate() {
            tx.execute(
                "INSERT INTO schedule_file (schedule_id,file_id,position,caption) VALUES (?,?,?,?)",
                params![id, attachment.id, position, attachment.file.caption],
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }

    pub fn cancel(
        &mut self,
        profile: &str,
        identity: &str,
        id: &str,
        revision: u32,
    ) -> Result<(), String> {
        let tx = self.db.transaction().map_err(db_error)?;
        let schedule = lookup(&tx, profile, identity, id)?;
        if schedule.revision != revision {
            return Err("schedule_changed".into());
        }
        let busy: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM occurrence WHERE schedule_id=? AND state IN ('queued','sending'))",
            [id], |row| row.get(0),
        ).map_err(db_error)?;
        if busy {
            return Err("delivery_in_progress".into());
        }
        tx.execute("DELETE FROM schedule WHERE id=?", [id])
            .map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    pub fn decide(
        &mut self,
        account: &str,
        identity: &str,
        id: &str,
        action: Action,
        ready: bool,
        now: i64,
    ) -> Result<(), String> {
        let tx = self.db.transaction().map_err(db_error)?;
        let (schedule_id, state): (String, String) = tx.query_row(
            "SELECT o.schedule_id,o.state FROM occurrence o JOIN schedule s ON s.id=o.schedule_id
             WHERE o.id=? AND s.profile=? AND s.identity=?",
            params![id, account, identity], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(db_error)?.ok_or("schedule_changed")?;
        match (action, state.as_str()) {
            (Action::Skip, "missed" | "failed" | "uncertain") => {
                tx.execute("DELETE FROM occurrence WHERE id=?", [id])
                    .map_err(db_error)?;
                prune_schedule(&tx, &schedule_id)?;
            }
            (Action::Send, "missed") | (Action::Retry, "failed") if ready => {
                let schedule = lookup(&tx, account, identity, &schedule_id)?;
                if !may_queue(&tx, &schedule)? {
                    return Err("repeat_limit_pending".into());
                }
                tx.execute(
                    "UPDATE occurrence SET state='queued',approved_at=? WHERE id=?",
                    params![now, id],
                )
                .map_err(db_error)?;
                tx.execute("UPDATE part SET state='pending',message_id=NULL WHERE occurrence_id=? AND state='failed'", [id]).map_err(db_error)?;
            }
            // An uncertain send may already have reached the chat. Retry is
            // offered only after the automatic lookups are exhausted, and the
            // page warns about a possible duplicate before calling this.
            (Action::Retry, "uncertain") if ready && exhausted_checks(&tx, id)? => {
                let schedule = lookup(&tx, account, identity, &schedule_id)?;
                if !may_queue(&tx, &schedule)? {
                    return Err("repeat_limit_pending".into());
                }
                tx.execute(
                    "UPDATE occurrence SET state='queued',approved_at=? WHERE id=?",
                    params![now, id],
                )
                .map_err(db_error)?;
                tx.execute(
                    "UPDATE part SET state='pending',message_id=NULL,checks=0 WHERE occurrence_id=? AND state='unknown'",
                    [id],
                )
                .map_err(db_error)?;
            }
            (Action::Send, "missed") | (Action::Retry, "failed" | "uncertain") => {
                return Err("account_unavailable".into())
            }
            _ => return Err("schedule_changed".into()),
        }
        tx.commit().map_err(db_error)
    }

    pub fn linked_messages(
        &self,
        profile: &str,
        identity: [u8; 32],
    ) -> Result<Vec<crate::todo::TodoMessageRef>, String> {
        let mut query = self.db.prepare("SELECT s.identity, src.message FROM schedule s JOIN schedule_source src ON src.schedule_id=s.id WHERE s.profile=?1 UNION ALL SELECT s.identity, src.message FROM occurrence_source src JOIN occurrence o ON o.id=src.occurrence_id JOIN schedule s ON s.id=o.schedule_id WHERE s.profile=?1 UNION ALL SELECT identity,message FROM schedule_source_handled WHERE profile=?1").map_err(db_error)?;
        let rows = query
            .query_map([profile], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_error)?;
        let mut messages = Vec::new();
        for row in rows {
            let (owner, message) = row.map_err(db_error)?;
            if crate::todo::identity_digest(&owner).ok() == Some(identity) {
                messages.push(serde_json::from_str(&message).map_err(|_| "schedule_storage")?);
            }
        }
        Ok(messages)
    }

    pub fn schedules(&self, profile: &str, identity: &str) -> Result<Vec<Schedule>, String> {
        let mut query = self.db.prepare(
            "SELECT id,revision,chat_id,chat_name,text,local_at,time_zone,repeat,next_due,successful
             FROM schedule WHERE profile=? AND identity=? ORDER BY next_due IS NULL,next_due,id",
        ).map_err(db_error)?;
        let schedules = query
            .query_map(params![profile, identity], map_schedule)
            .map_err(db_error)?;
        schedules
            .map(|row| {
                let mut schedule = row.map_err(db_error)?;
                schedule.attachments = attachments_for_schedule(&self.db, &schedule.id)?;
                schedule.addressed_message = source_for_schedule(&self.db, &schedule.id)?;
                Ok(schedule)
            })
            .collect()
    }

    pub fn review(&self, profile: &str, identity: &str) -> Result<Vec<Review>, String> {
        let mut query = self
            .db
            .prepare(
                "SELECT o.id,o.schedule_id,o.chat_id,o.chat_name,o.text,o.due,o.state,s.time_zone,
                        (SELECT MAX(p.checks) FROM part p WHERE p.occurrence_id=o.id)
             FROM occurrence o JOIN schedule s ON s.id=o.schedule_id
             WHERE s.profile=? AND s.identity=? AND o.state IN ('missed','failed','uncertain')
             ORDER BY o.due,o.id",
            )
            .map_err(db_error)?;
        let rows = query
            .query_map(params![profile, identity], |row| {
                Ok(Review {
                    occurrence_id: row.get(0)?,
                    schedule_id: row.get(1)?,
                    chat_id: row.get(2)?,
                    chat_name: row.get(3)?,
                    text: row.get(4)?,
                    attachments: vec![],
                    due_ms: row.get(5)?,
                    state: row.get(6)?,
                    time_zone: row.get(7)?,
                    checks: row.get(8)?,
                })
            })
            .map_err(db_error)?;
        rows.map(|row| {
            let mut review = row.map_err(db_error)?;
            review.attachments = attachments_for_occurrence(&self.db, &review.occurrence_id)?;
            Ok(review)
        })
        .collect()
    }

    /// Remember the number a profile last reported as signed in.
    pub fn link(&self, profile: &str, identity: &str) -> Result<(), String> {
        self.db
            .execute(
                "INSERT OR REPLACE INTO linked (profile,identity) VALUES (?,?)",
                params![profile, identity],
            )
            .map_err(db_error)?;
        Ok(())
    }

    pub fn pending_accounts(&self) -> Result<Vec<PendingAccount>, String> {
        let mut query = self
            .db
            .prepare(concat!(
                "SELECT s.profile,COUNT(*) FROM occurrence o JOIN schedule s ON s.id=o.schedule_id
             WHERE o.state IN ('missed','failed','uncertain') AND ",
                linked_only!(),
                " GROUP BY s.profile ORDER BY s.profile",
            ))
            .map_err(db_error)?;
        let rows = query
            .query_map([], |row| {
                Ok(PendingAccount {
                    account_id: row.get(0)?,
                    count: row.get(1)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    pub fn due(
        &mut self,
        now: i64,
        live: impl Fn(&str, &str, i64) -> bool,
    ) -> Result<bool, String> {
        let tx = self.db.transaction().map_err(db_error)?;
        let schedules = {
            let mut query = tx.prepare(concat!(
                "SELECT id,revision,chat_id,chat_name,text,local_at,time_zone,repeat,next_due,successful,
                        profile,identity,next_index FROM schedule s WHERE next_due<=? AND ",
                linked_only!(),
                " ORDER BY next_due,id",
            )).map_err(db_error)?;
            let rows = query
                .query_map([now], |row| {
                    Ok((
                        map_schedule(row)?,
                        row.get::<_, String>(10)?,
                        row.get::<_, String>(11)?,
                        row.get::<_, u32>(12)?,
                    ))
                })
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db_error)?
        };
        for (schedule, profile, identity, from) in &schedules {
            let calendar = Calendar::new(
                &schedule.local_at,
                &schedule.time_zone,
                schedule.repeat.as_ref(),
            )?;
            let Some((index, due)) = calendar
                .latest_due(*from, now)
                .and_then(|index| calendar.due(index).map(|due| (index, due)))
            else {
                // An updated zone database can move the computed due time
                // later than the stored instant. Let other due rows proceed.
                tx.execute(
                    "UPDATE schedule SET next_due=? WHERE id=?",
                    params![calendar.due(*from), schedule.id],
                )
                .map_err(db_error)?;
                prune_schedule(&tx, &schedule.id)?;
                continue;
            };
            let live = live(profile, identity, due) && may_queue(&tx, schedule)?;
            if live {
                if index > *from {
                    let missed = calendar.due(index - 1).ok_or("invalid_schedule")?;
                    insert_occurrence(&tx, schedule, missed, "missed")?;
                }
                insert_occurrence(&tx, schedule, due, "queued")?;
            } else {
                insert_occurrence(&tx, schedule, due, "missed")?;
            }
            tx.execute(
                "UPDATE schedule SET next_due=?, next_index=? WHERE id=?",
                params![calendar.due(index + 1), index + 1, schedule.id],
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)?;
        Ok(!schedules.is_empty())
    }

    pub fn deadlines(&self) -> Result<Vec<(String, i64)>, String> {
        let mut query = self
            .db
            .prepare(concat!(
                "SELECT profile,MIN(next_due) FROM schedule s WHERE next_due IS NOT NULL AND ",
                linked_only!(),
                " GROUP BY profile",
            ))
            .map_err(db_error)?;
        let rows = query
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    pub fn candidates(&self) -> Result<Vec<Candidate>, String> {
        // A part whose automatic lookups are used up waits for the user.
        let mut query = self.db.prepare(
            "SELECT o.id,s.profile,s.identity,o.chat_id,o.text,p.position,p.message_id,o.state='uncertain',
                    f.id,f.name,f.mime,f.size,f.mode,p.caption,s.id,o.due,o.approved_at,
                    EXISTS(SELECT 1 FROM part sent WHERE sent.occurrence_id=o.id AND sent.state='acked')
             FROM occurrence o JOIN schedule s ON s.id=o.schedule_id
             JOIN part p ON p.occurrence_id=o.id LEFT JOIN file f ON f.id=p.file_id
             WHERE o.state IN ('queued','uncertain') AND p.position=(
                SELECT MIN(eligible.position) FROM part eligible
                WHERE eligible.occurrence_id=o.id
                AND eligible.state=CASE o.state WHEN 'queued' THEN 'pending' ELSE 'unknown' END
                AND (o.state='queued' OR eligible.checks<?)
             )
             ORDER BY o.state='uncertain' DESC,o.due,p.position",
        ).map_err(db_error)?;
        let rows = query
            .query_map([MAX_LOOKUPS], |row| {
                Ok(Candidate {
                    occurrence_id: row.get(0)?,
                    schedule_id: row.get(14)?,
                    due_ms: row.get(15)?,
                    approved_at: row.get(16)?,
                    partially_sent: row.get(17)?,
                    account: row.get(1)?,
                    identity: row.get(2)?,
                    chat_id: row.get(3)?,
                    text: row.get(4)?,
                    position: row.get(5)?,
                    message_id: row.get(6)?,
                    reconciliation: row.get(7)?,
                    attachment: row
                        .get::<_, Option<String>>(8)?
                        .map(|_| map_attachment(row, 8))
                        .transpose()?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    pub fn dispatch(&mut self, candidate: &Candidate) -> Result<(), String> {
        if candidate.reconciliation {
            return Ok(());
        }
        let tx = self.db.transaction().map_err(db_error)?;
        tx.execute(
            "UPDATE occurrence SET state='sending' WHERE id=?",
            [&candidate.occurrence_id],
        )
        .map_err(db_error)?;
        tx.execute(
            "UPDATE part SET state='inflight' WHERE occurrence_id=? AND position=?",
            params![candidate.occurrence_id, candidate.position],
        )
        .map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    pub fn prepare(&self, candidate: &Candidate, message_id: &str) -> Result<(), String> {
        let changed = self.db.execute(
            "UPDATE part SET message_id=? WHERE occurrence_id=? AND position=? AND state='inflight' AND message_id IS NULL",
            params![message_id, candidate.occurrence_id, candidate.position],
        ).map_err(db_error)?;
        if changed == 1 {
            Ok(())
        } else {
            Err("delivery_changed".into())
        }
    }

    pub fn finish(
        &mut self,
        candidate: &Candidate,
        outcome: Outcome,
        prepared: bool,
    ) -> Result<(), String> {
        let tx = self.db.transaction().map_err(db_error)?;
        let id = &candidate.occurrence_id;
        let part_state = match (outcome, candidate.reconciliation, prepared) {
            (Outcome::Sent, _, true) => "acked",
            (_, true, _) => "unknown",
            (Outcome::Rejected, false, _) => "failed",
            (Outcome::Unknown | Outcome::Unavailable, false, true) => "unknown",
            (Outcome::Unavailable, false, false) => "pending",
            _ => "failed",
        };
        if part_state == "unknown" {
            // Count the lookups that left this part unresolved. A stable
            // WhatsApp session reports no change, so without a bound the part
            // would be looked up forever. The part stays unknown either way:
            // the message may have been delivered, so it must never be
            // re-sent automatically. The count only unlocks an explicit Retry
            // that the review explains before the user chooses it.
            let checks: u32 = tx
                .query_row(
                    "SELECT checks FROM part WHERE occurrence_id=? AND position=?",
                    params![id, candidate.position],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            tx.execute(
                "UPDATE part SET checks=? WHERE occurrence_id=? AND position=?",
                params![checks.saturating_add(1), id, candidate.position],
            )
            .map_err(db_error)?;
        }
        tx.execute(
            "UPDATE part SET state=? WHERE occurrence_id=? AND position=?",
            params![part_state, id, candidate.position],
        )
        .map_err(db_error)?;
        let count = |state: &str| {
            tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM part WHERE occurrence_id=? AND state=?)",
                params![id, state],
                |row| row.get::<_, bool>(0),
            )
            .map_err(db_error)
        };
        let new_state = if count("unknown")? {
            "uncertain"
        } else if count("failed")? || (candidate.reconciliation && count("pending")?) {
            "failed"
        } else if count("pending")? {
            if matches!(outcome, Outcome::Unavailable) {
                if count("acked")? {
                    "failed"
                } else {
                    "missed"
                }
            } else {
                "queued"
            }
        } else {
            complete_occurrence(&tx, id)?;
            return tx.commit().map_err(db_error);
        };
        tx.execute(
            "UPDATE occurrence SET state=? WHERE id=?",
            params![new_state, id],
        )
        .map_err(db_error)?;
        if new_state == "missed" {
            tx.execute(
                "DELETE FROM occurrence AS older WHERE state='missed'
                 AND schedule_id=(SELECT schedule_id FROM occurrence WHERE id=?)
                 AND EXISTS(SELECT 1 FROM occurrence newer WHERE newer.schedule_id=older.schedule_id
                 AND newer.state='missed' AND (newer.due,newer.rowid)>(older.due,older.rowid))",
                [id],
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }

    pub fn remove_account(&mut self, profile: &str) -> Result<(), String> {
        let tx = self.db.transaction().map_err(db_error)?;
        tx.execute("DELETE FROM linked WHERE profile=?", [profile])
            .map_err(db_error)?;
        tx.execute(
            "DELETE FROM schedule_source_handled WHERE profile=?",
            [profile],
        )
        .map_err(db_error)?;
        tx.execute(
            "DELETE FROM schedule_source_history WHERE profile=?",
            [profile],
        )
        .map_err(db_error)?;
        tx.execute("DELETE FROM schedule WHERE profile=?", [profile])
            .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(())
    }

    pub fn take_unreferenced(&self) -> Result<Vec<String>, String> {
        let mut query = self
            .db
            .prepare(
                "DELETE FROM file
             WHERE NOT EXISTS(SELECT 1 FROM schedule_file WHERE file_id=file.id)
             AND NOT EXISTS(SELECT 1 FROM part WHERE file_id=file.id)
             RETURNING id",
            )
            .map_err(db_error)?;
        let rows = query.query_map([], |row| row.get(0)).map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    pub fn has_attachment(&self, id: &str) -> Result<bool, String> {
        self.db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM file WHERE id=?)",
                [id],
                |row| row.get(0),
            )
            .map_err(db_error)
    }
}

impl Mode {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
            Self::Document => "document",
            Self::Voice => "voice",
        }
    }
}

fn db_error(_error: rusqlite::Error) -> String {
    // Avoid exposing message data, paths, or raw SQL to the remote webview.
    "schedule_storage".into()
}

fn source_for_schedule(
    db: &Connection,
    id: &str,
) -> Result<Option<crate::todo::TodoMessageRef>, String> {
    let raw: Option<String> = db
        .query_row(
            "SELECT message FROM schedule_source WHERE schedule_id=?",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    raw.map(|value| serde_json::from_str(&value).map_err(|_| "schedule_storage".to_string()))
        .transpose()
}

fn lookup(db: &Connection, profile: &str, identity: &str, id: &str) -> Result<Schedule, String> {
    db.query_row(
        "SELECT id,revision,chat_id,chat_name,text,local_at,time_zone,repeat,next_due,successful
         FROM schedule WHERE profile=? AND identity=? AND id=?",
        params![profile, identity, id],
        map_schedule,
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "schedule_changed".into())
}

fn map_schedule(row: &rusqlite::Row<'_>) -> rusqlite::Result<Schedule> {
    let repeat = row
        .get::<_, Option<String>>(7)?
        .map(|value| {
            serde_json::from_str(&value).map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    7,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
        })
        .transpose()?;
    Ok(Schedule {
        id: row.get(0)?,
        revision: row.get(1)?,
        chat_id: row.get(2)?,
        chat_name: row.get(3)?,
        text: row.get(4)?,
        attachments: vec![],
        local_at: row.get(5)?,
        time_zone: row.get(6)?,
        repeat,
        next_due_ms: row.get(8)?,
        successful_sends: row.get(9)?,
        addressed_message: None,
    })
}

fn map_attachment(row: &rusqlite::Row<'_>, from: usize) -> rusqlite::Result<Attachment> {
    let mode = match row.get::<_, String>(from + 4)?.as_str() {
        "image" => Mode::Image,
        "video" => Mode::Video,
        "document" => Mode::Document,
        "voice" => Mode::Voice,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(Attachment {
        id: row.get(from)?,
        file: FileInput {
            name: row.get(from + 1)?,
            mime: row.get(from + 2)?,
            size: row.get(from + 3)?,
            mode,
            caption: row.get(from + 5)?,
        },
    })
}

fn attachments_for_schedule(db: &Connection, id: &str) -> Result<Vec<Attachment>, String> {
    attachments(db, id, "SELECT f.id,f.name,f.mime,f.size,f.mode,sf.caption
        FROM schedule_file sf JOIN file f ON f.id=sf.file_id WHERE sf.schedule_id=? ORDER BY sf.position")
}

fn attachments_for_occurrence(db: &Connection, id: &str) -> Result<Vec<Attachment>, String> {
    attachments(
        db,
        id,
        "SELECT f.id,f.name,f.mime,f.size,f.mode,p.caption
        FROM part p JOIN file f ON f.id=p.file_id WHERE p.occurrence_id=? ORDER BY p.position",
    )
}

fn attachments(db: &Connection, id: &str, sql: &str) -> Result<Vec<Attachment>, String> {
    let mut query = db.prepare(sql).map_err(db_error)?;
    let rows = query
        .query_map([id], |row| map_attachment(row, 0))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

/// Whether every unresolved part of an occurrence has used up its automatic
/// delivery lookups.
fn exhausted_checks(tx: &Transaction<'_>, id: &str) -> Result<bool, String> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM part WHERE occurrence_id=? AND state='unknown')
            AND NOT EXISTS(SELECT 1 FROM part WHERE occurrence_id=? AND state='unknown' AND checks<?)",
        params![id, id, MAX_LOOKUPS],
        |row| row.get(0),
    )
    .map_err(db_error)
}

/// The wall-clock part of a saved local time, ignoring its date.
fn clock(local_at: &str) -> &str {
    local_at.split_once('T').map_or(local_at, |(_, time)| time)
}

fn same_repeat(left: Option<&Repeat>, right: Option<&Repeat>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(left), Some(right)) => {
            std::mem::discriminant(&left.unit) == std::mem::discriminant(&right.unit)
                && left.interval == right.interval
        }
        _ => false,
    }
}

fn may_queue(tx: &Transaction<'_>, schedule: &Schedule) -> Result<bool, String> {
    let Some(max_sends) = schedule.repeat.as_ref().and_then(|rule| rule.max_sends) else {
        return Ok(true);
    };
    Ok(schedule
        .successful_sends
        .saturating_add(reserved_sends(tx, &schedule.id)?)
        < max_sends)
}

fn reserved_sends(tx: &Transaction<'_>, schedule_id: &str) -> Result<u32, String> {
    tx.query_row(
        "SELECT COUNT(*) FROM occurrence WHERE schedule_id=? AND state IN ('queued','sending','uncertain')",
        [schedule_id], |row| row.get(0),
    ).map_err(db_error)
}

fn insert_occurrence(
    tx: &Transaction<'_>,
    schedule: &Schedule,
    due: i64,
    state: &str,
) -> Result<(), String> {
    if state == "missed" {
        let has_later: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM occurrence WHERE schedule_id=? AND state='missed' AND due>?)",
            params![schedule.id,due], |row| row.get(0),
        ).map_err(db_error)?;
        if has_later {
            return Ok(());
        }
        tx.execute(
            "DELETE FROM occurrence WHERE schedule_id=? AND state='missed' AND due<=?",
            params![schedule.id, due],
        )
        .map_err(db_error)?;
    }
    let id = new_id()?;
    tx.execute(
        "INSERT INTO occurrence (id,schedule_id,chat_id,chat_name,text,due,state) VALUES (?,?,?,?,?,?,?)",
        params![
            id,
            schedule.id,
            schedule.chat_id,
            schedule.chat_name,
            schedule.text,
            due,
            state
        ],
    )
    .map_err(db_error)?;
    tx.execute("INSERT INTO occurrence_source (occurrence_id,message) SELECT ?,message FROM schedule_source WHERE schedule_id=?", params![id, schedule.id]).map_err(db_error)?;
    if tx
        .execute(
            "INSERT INTO part(occurrence_id,position,file_id,caption,state)
         SELECT ?,position,file_id,caption,'pending' FROM schedule_file WHERE schedule_id=?",
            params![id, schedule.id],
        )
        .map_err(db_error)?
        == 0
    {
        tx.execute(
            "INSERT INTO part(occurrence_id,position,state) VALUES (?,0,'pending')",
            [id],
        )
        .map_err(db_error)?;
    }
    Ok(())
}

fn complete_occurrence(tx: &Transaction<'_>, id: &str) -> Result<(), String> {
    let (schedule_id, raw_repeat, successful): (String, Option<String>, u32) = tx.query_row(
        "SELECT s.id,s.repeat,s.successful FROM occurrence o JOIN schedule s ON s.id=o.schedule_id WHERE o.id=?",
        [id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
    ).map_err(db_error)?;
    let raw_source: Option<String> = tx
        .query_row(
            "SELECT message FROM occurrence_source WHERE occurrence_id=?",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    if let Some(raw_source) = raw_source {
        let source: crate::todo::TodoMessageRef =
            serde_json::from_str(&raw_source).map_err(|_| "schedule_storage")?;
        let reference = crate::todo::TodoMessageRef {
            msg_id: source.msg_id,
            msg_token: source.msg_token,
            chat_id: source.chat_id,
            ..Default::default()
        };
        let encoded = serde_json::to_string(&reference).map_err(|_| "schedule_storage")?;
        tx.execute(
            "INSERT OR IGNORE INTO schedule_source_handled (schedule_id,profile,identity,message)
             SELECT id,profile,identity,? FROM schedule WHERE id=?",
            params![encoded, schedule_id],
        )
        .map_err(db_error)?;
    }
    let new_successful = successful.saturating_add(1);
    let rule = raw_repeat
        .map(|raw| serde_json::from_str::<Repeat>(&raw))
        .transpose()
        .map_err(|_| "invalid_repeat")?;
    tx.execute("DELETE FROM occurrence WHERE id=?", [id])
        .map_err(db_error)?;
    if rule
        .and_then(|repeat| repeat.max_sends)
        .is_some_and(|limit| new_successful >= limit)
    {
        tx.execute("DELETE FROM schedule WHERE id=?", [schedule_id])
            .map_err(db_error)?;
    } else {
        tx.execute(
            "UPDATE schedule SET successful=? WHERE id=?",
            params![new_successful, schedule_id],
        )
        .map_err(db_error)?;
        prune_schedule(tx, &schedule_id)?;
    }
    Ok(())
}

fn prune_schedule(tx: &Transaction<'_>, id: &str) -> Result<(), String> {
    tx.execute(
        "DELETE FROM schedule WHERE id=? AND next_due IS NULL
        AND NOT EXISTS(SELECT 1 FROM occurrence WHERE schedule_id=schedule.id)",
        [id],
    )
    .map_err(db_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduled_messages::calendar::Unit;

    const PROFILE: &str = "default";
    const IDENTITY: &str = "16661234567@c.us";

    fn input() -> SaveInput {
        SaveInput {
            id: None,
            revision: None,
            chat_id: "17771234567@c.us".into(),
            chat_name: "Test chat".into(),
            text: "first line\n🙂 second line".into(),
            local_at: "2030-01-01T09:00".into(),
            time_zone: "UTC".into(),
            repeat: None,
            stage_id: None,
            keep_attachment_ids: vec![],
            first_caption: None,
            addressed_message: None,
        }
    }

    fn due(input: &SaveInput, index: u32) -> i64 {
        Calendar::new(&input.local_at, &input.time_zone, input.repeat.as_ref())
            .unwrap()
            .due(index)
            .unwrap()
    }

    fn attachments() -> Vec<Attachment> {
        (0..3)
            .map(|index| Attachment {
                id: format!("file-{index}"),
                file: FileInput {
                    name: format!("file-{index}.txt"),
                    mime: "text/plain".into(),
                    size: 10,
                    mode: Mode::Document,
                    caption: format!("caption {index}"),
                },
            })
            .collect()
    }

    fn claim_ack(store: &mut Store, candidate: &Candidate) {
        store.dispatch(candidate).unwrap();
        store.prepare(candidate, "test-message-id").unwrap();
        store.finish(candidate, Outcome::Sent, true).unwrap();
    }

    #[test]
    fn linked_source_is_scoped_editable_and_survives_successful_delivery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("linked.sqlite");
        let mut store = Store::open(&path).unwrap();
        let mut draft = input();
        let message = crate::todo::TodoMessageRef {
            msg_id: "false_17771234567@c.us_ABCDEF1234567890".into(),
            msg_token: "ABCDEF1234567890".into(),
            chat_id: Some(draft.chat_id.clone()),
            snippet: "Original request".into(),
            ..Default::default()
        };
        draft.addressed_message = Some(message.clone());
        let now = due(&draft, 0) - 1000;
        store.save(PROFILE, IDENTITY, &draft, &[], now).unwrap();
        let saved = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        assert_eq!(saved.addressed_message, Some(message.clone()));
        let owner = crate::todo::identity_digest(IDENTITY).unwrap();
        assert_eq!(
            store.linked_messages(PROFILE, owner).unwrap(),
            vec![message.clone()]
        );
        assert!(store.linked_messages("other", owner).unwrap().is_empty());
        assert!(store.linked_messages(PROFILE, [2; 32]).unwrap().is_empty());
        draft.id = Some(saved.id.clone());
        draft.revision = Some(saved.revision);
        draft.text = "Edited response".into();
        store.save(PROFILE, IDENTITY, &draft, &[], now).unwrap();
        assert_eq!(
            store.schedules(PROFILE, IDENTITY).unwrap()[0].addressed_message,
            Some(message.clone())
        );
        store.due(due(&draft, 0), |_, _, _| true).unwrap();
        let candidate = store.candidates().unwrap().into_iter().next().unwrap();
        claim_ack(&mut store, &candidate);
        assert!(store.schedules(PROFILE, IDENTITY).unwrap().is_empty());
        drop(store);
        let mut store = Store::open(&path).unwrap();
        let retained = store.linked_messages(PROFILE, owner).unwrap();
        assert_eq!(retained.len(), 1);
        assert!(crate::todo::same_linked_message(&retained[0], &message));
        assert!(retained[0].snippet.is_empty());
        store.remove_account(PROFILE).unwrap();
        assert!(store.linked_messages(PROFILE, owner).unwrap().is_empty());
    }

    #[test]
    fn recurring_edits_preserve_each_occurrences_link_and_success_history() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recurring-links.sqlite");
        let mut store = Store::open(&path).unwrap();
        let mut draft = input();
        draft.repeat = Some(Repeat {
            unit: Unit::Day,
            interval: 1,
            end_date: None,
            max_sends: Some(2),
        });
        let first = crate::todo::TodoMessageRef {
            msg_id: "FIRSTMESSAGE123456".into(),
            chat_id: Some(draft.chat_id.clone()),
            ..Default::default()
        };
        let second = crate::todo::TodoMessageRef {
            msg_id: "SECONDMESSAGE12345".into(),
            chat_id: Some(draft.chat_id.clone()),
            ..Default::default()
        };
        draft.addressed_message = Some(first.clone());
        let first_due = due(&draft, 0);
        store
            .save(PROFILE, IDENTITY, &draft, &[], first_due - 1000)
            .unwrap();
        store.due(first_due, |_, _, _| false).unwrap();
        let missed = store.review(PROFILE, IDENTITY).unwrap().pop().unwrap();
        let saved = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        draft.id = Some(saved.id);
        draft.revision = Some(saved.revision);
        draft.addressed_message = Some(second.clone());
        store
            .save(PROFILE, IDENTITY, &draft, &[], first_due + 1)
            .unwrap();
        let owner = crate::todo::identity_digest(IDENTITY).unwrap();
        let linked = store.linked_messages(PROFILE, owner).unwrap();
        assert!(linked
            .iter()
            .any(|m| crate::todo::same_linked_message(m, &first)));
        assert!(linked
            .iter()
            .any(|m| crate::todo::same_linked_message(m, &second)));
        store
            .decide(
                PROFILE,
                IDENTITY,
                &missed.occurrence_id,
                Action::Send,
                true,
                first_due + 2,
            )
            .unwrap();
        let candidate = store.candidates().unwrap().remove(0);
        claim_ack(&mut store, &candidate);
        store.due(due(&draft, 1), |_, _, _| true).unwrap();
        let candidate = store.candidates().unwrap().remove(0);
        claim_ack(&mut store, &candidate);
        drop(store);
        let store = Store::open(&path).unwrap();
        let linked = store.linked_messages(PROFILE, owner).unwrap();
        assert!(linked
            .iter()
            .any(|m| crate::todo::same_linked_message(m, &first)));
        assert!(linked
            .iter()
            .any(|m| crate::todo::same_linked_message(m, &second)));
    }

    #[test]
    fn cancelling_an_unsent_link_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("cancel.sqlite")).unwrap();
        let mut draft = input();
        draft.addressed_message = Some(crate::todo::TodoMessageRef {
            msg_id: "ABCDEF1234567890".into(),
            chat_id: Some(draft.chat_id.clone()),
            ..Default::default()
        });
        store
            .save(PROFILE, IDENTITY, &draft, &[], due(&draft, 0) - 1)
            .unwrap();
        let saved = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        store
            .cancel(PROFILE, IDENTITY, &saved.id, saved.revision)
            .unwrap();
        assert!(store
            .linked_messages(PROFILE, crate::todo::identity_digest(IDENTITY).unwrap())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn voice_roundtrips_across_restart_and_rejects_text_captions_or_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("voice.sqlite");
        let mut store = Store::open(&path).unwrap();
        let mut input = input();
        input.text.clear();
        let voice = Attachment {
            id: "voice-opus".into(),
            file: FileInput {
                name: "voice-note.ogg".into(),
                mime: "audio/ogg; codecs=opus".into(),
                size: 100,
                mode: Mode::Voice,
                caption: String::new(),
            },
        };
        let now = due(&input, 0) - 1;
        input.text = "draft".into();
        assert!(store
            .save(PROFILE, IDENTITY, &input, std::slice::from_ref(&voice), now)
            .is_err());
        input.text.clear();
        let mut captioned = voice.clone();
        captioned.file.caption = "caption".into();
        assert!(store
            .save(PROFILE, IDENTITY, &input, &[captioned], now)
            .is_err());
        assert!(store
            .save(
                PROFILE,
                IDENTITY,
                &input,
                &[voice.clone(), attachments()[0].clone()],
                now
            )
            .is_err());
        assert!(store.schedules(PROFILE, IDENTITY).unwrap().is_empty());
        store
            .save(PROFILE, IDENTITY, &input, &[voice], now)
            .unwrap();
        drop(store);
        let mut store = Store::open(&path).unwrap();
        let saved = store.schedules(PROFILE, IDENTITY).unwrap().remove(0);
        assert!(matches!(saved.attachments[0].file.mode, Mode::Voice));
        assert_eq!(saved.attachments[0].file.mime, "audio/ogg; codecs=opus");
        input.id = Some(saved.id);
        input.revision = Some(saved.revision);
        input.keep_attachment_ids = vec!["voice-opus".into()];
        input.first_caption = Some("caption".into());
        assert!(store.save(PROFILE, IDENTITY, &input, &[], now).is_err());
        assert_eq!(store.schedules(PROFILE, IDENTITY).unwrap()[0].revision, 1);
        store.due(now + 1, |_, _, _| false).unwrap();
        let missed = store.review(PROFILE, IDENTITY).unwrap().remove(0);
        assert_eq!(missed.state, "missed");
        assert!(store.candidates().unwrap().is_empty());
        assert_eq!(
            store.decide(
                PROFILE,
                IDENTITY,
                &missed.occurrence_id,
                Action::Send,
                false,
                now + 2,
            ),
            Err("account_unavailable".into())
        );
        store
            .decide(
                PROFILE,
                IDENTITY,
                &missed.occurrence_id,
                Action::Send,
                true,
                now + 3,
            )
            .unwrap();
        let candidate = store.candidates().unwrap().remove(0);
        assert_eq!(candidate.approved_at, Some(now + 3));
        assert!(matches!(
            candidate.attachment.as_ref().map(|file| &file.file.mode),
            Some(Mode::Voice)
        ));
        claim_ack(&mut store, &candidate);
        assert!(store.schedules(PROFILE, IDENTITY).unwrap().is_empty());
    }

    #[test]
    fn scheduler_catches_up_latest_per_series_and_only_success_uses_an_allowance() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let mut input = input();
        input.repeat = Some(Repeat {
            unit: Unit::Day,
            interval: 2,
            end_date: None,
            max_sends: Some(1),
        });
        let first = due(&input, 0);
        let latest = due(&input, 3);
        Store::open(&path)
            .unwrap()
            .save(PROFILE, IDENTITY, &input, &[], first - 1)
            .unwrap();

        let mut store = Store::open(&path).unwrap();
        store.due(latest, |_, _, _| false).unwrap();
        let rows = store.review(PROFILE, IDENTITY).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].due_ms, latest);
        assert_eq!(rows[0].text, input.text);
        assert_eq!(store.pending_accounts().unwrap()[0].count, 1);
        assert!(store
            .review(PROFILE, "18881234567@c.us")
            .unwrap()
            .is_empty());
        assert!(store.schedules("acct-1", IDENTITY).unwrap().is_empty());
        assert!(store.candidates().unwrap().is_empty());
        store
            .decide(
                PROFILE,
                IDENTITY,
                &rows[0].occurrence_id,
                Action::Skip,
                true,
                latest + 5,
            )
            .unwrap();
        let schedule = &store.schedules(PROFILE, IDENTITY).unwrap()[0];
        let next = due(&input, 4);
        assert_eq!(schedule.next_due_ms, Some(next));
        assert_eq!(schedule.successful_sends, 0);

        store.due(next, |_, _, _| false).unwrap();
        let rows = store.review(PROFILE, IDENTITY).unwrap();
        assert!(store
            .decide(
                PROFILE,
                IDENTITY,
                &rows[0].occurrence_id,
                Action::Send,
                false,
                next + 5
            )
            .is_err());
        store
            .decide(
                PROFILE,
                IDENTITY,
                &rows[0].occurrence_id,
                Action::Send,
                true,
                next + 5,
            )
            .unwrap();
        let candidate = &store.candidates().unwrap()[0];
        assert_eq!(candidate.approved_at, Some(next + 5));
        claim_ack(&mut store, candidate);
        assert!(store.schedules(PROFILE, IDENTITY).unwrap().is_empty());
    }

    #[test]
    fn equal_instants_from_a_skipped_local_day_keep_the_missed_occurrence() {
        let mut store = Store::open(Path::new(":memory:")).unwrap();
        let mut input = input();
        input.local_at = "2011-12-29T10:00".into();
        input.time_zone = "Pacific/Apia".into();
        input.repeat = Some(Repeat {
            unit: Unit::Day,
            interval: 1,
            end_date: None,
            max_sends: None,
        });
        let first = due(&input, 0);
        let shared = due(&input, 2);
        assert_eq!(due(&input, 1), shared);
        store
            .save(PROFILE, IDENTITY, &input, &[], first - 1)
            .unwrap();
        store.due(shared, |_, _, _| true).unwrap();

        let review = store.review(PROFILE, IDENTITY).unwrap();
        let queued = store.candidates().unwrap();
        assert_eq!(review.len(), 1);
        assert_eq!(queued.len(), 1);
        assert_eq!(review[0].due_ms, shared);
        assert_eq!(queued[0].due_ms, shared);
        assert_eq!(
            store.schedules(PROFILE, IDENTITY).unwrap()[0].next_due_ms,
            Some(due(&input, 3))
        );
    }

    #[test]
    fn restart_reconciles_a_prepared_file_without_replaying_acknowledged_parts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let mut input = input();
        input.text.clear();
        let at = due(&input, 0);
        {
            let mut store = Store::open(&path).unwrap();
            store
                .save(PROFILE, IDENTITY, &input, &attachments(), at - 10)
                .unwrap();
            store.due(at, |_, _, _| true).unwrap();
            let jobs = store.candidates().unwrap();
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0].position, 0);
            claim_ack(&mut store, &jobs[0]);
            let jobs = store.candidates().unwrap();
            assert!(jobs[0].partially_sent);
            assert_eq!(jobs[0].position, 1);
            store.dispatch(&jobs[0]).unwrap();
            store.prepare(&jobs[0], "prepared-video-message").unwrap();
        }
        let mut store = Store::open(&path).unwrap();
        let jobs = store.candidates().unwrap();
        assert_eq!(jobs.len(), 1);
        assert!(jobs[0].reconciliation);
        assert_eq!(jobs[0].position, 1);
        assert_eq!(
            jobs[0].message_id.as_deref(),
            Some("prepared-video-message")
        );
        let review = store.review(PROFILE, IDENTITY).unwrap();
        assert_eq!(review[0].state, "uncertain");
        assert!(store
            .decide(
                PROFILE,
                IDENTITY,
                &review[0].occurrence_id,
                Action::Retry,
                true,
                at + 2
            )
            .is_err());
        store.finish(&jobs[0], Outcome::Rejected, true).unwrap();
        assert_eq!(
            store.review(PROFILE, IDENTITY).unwrap()[0].state,
            "uncertain"
        );
        store.finish(&jobs[0], Outcome::Sent, true).unwrap();
        let review = store.review(PROFILE, IDENTITY).unwrap();
        assert_eq!(review[0].state, "failed");
        assert_eq!(review[0].attachments[1].file.caption, "caption 1");
        assert!(store.candidates().unwrap().is_empty());
        store
            .decide(
                PROFILE,
                IDENTITY,
                &review[0].occurrence_id,
                Action::Retry,
                true,
                at + 3,
            )
            .unwrap();
        let jobs = store.candidates().unwrap();
        assert_eq!(jobs[0].position, 2);
        claim_ack(&mut store, &jobs[0]);
        assert!(store.schedules(PROFILE, IDENTITY).unwrap().is_empty());
        assert_eq!(store.take_unreferenced().unwrap().len(), 3);
    }

    #[test]
    fn edits_keep_missed_payload_and_stale_deadline_cannot_block_unrelated_work() {
        let mut store = Store::open(Path::new(":memory:")).unwrap();
        let mut input = input();
        input.repeat = Some(Repeat {
            unit: Unit::Day,
            interval: 1,
            end_date: None,
            max_sends: None,
        });
        let first = due(&input, 0);
        store
            .save(PROFILE, IDENTITY, &input, &[], first - 1)
            .unwrap();
        store
            .save("acct-1", IDENTITY, &input, &[], first - 1)
            .unwrap();
        let first_schedule = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        store
            .db
            .execute(
                "UPDATE schedule SET next_due=? WHERE id=?",
                params![first - 10, first_schedule.id],
            )
            .unwrap();
        store.due(first - 10, |_, _, _| false).unwrap();
        assert_eq!(
            store.schedules(PROFILE, IDENTITY).unwrap()[0].next_due_ms,
            Some(first)
        );

        let draft = input.text.clone();
        input.id = Some(first_schedule.id);
        input.revision = Some(first_schedule.revision);
        input.text = "replacement".into();
        assert!(store
            .save(PROFILE, IDENTITY, &input, &[], first + 1)
            .is_err());
        store.due(first + 1, |_, _, _| false).unwrap();
        store
            .save(PROFILE, IDENTITY, &input, &[], first + 1)
            .unwrap();
        assert_eq!(store.review(PROFILE, IDENTITY).unwrap()[0].text, draft);
        assert_eq!(store.review("acct-1", IDENTITY).unwrap()[0].text, draft);
        assert_eq!(
            store.schedules(PROFILE, IDENTITY).unwrap()[0].text,
            "replacement"
        );
    }

    #[test]
    fn edits_retained_caption_without_changing_the_missed_snapshot_or_attachment_id() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("captions.sqlite");
        let mut draft = input();
        draft.text.clear();
        draft.repeat = Some(Repeat {
            unit: Unit::Day,
            interval: 1,
            end_date: None,
            max_sends: None,
        });
        let first = due(&draft, 0);
        let next = due(&draft, 1);
        let files = attachments();
        let mut store = Store::open(&path).unwrap();
        store
            .save(PROFILE, IDENTITY, &draft, &files, first - 1)
            .unwrap();
        store.due(first, |_, _, _| false).unwrap();
        let schedule = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        draft.id = Some(schedule.id);
        draft.revision = Some(schedule.revision);
        draft.keep_attachment_ids = files.iter().map(|file| file.id.clone()).collect();
        draft.first_caption = Some("changed upcoming caption".into());
        store
            .save(PROFILE, IDENTITY, &draft, &[], first + 1)
            .unwrap();
        drop(store);

        let mut store = Store::open(&path).unwrap();
        let old = &store.review(PROFILE, IDENTITY).unwrap()[0].attachments[0];
        let upcoming = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        assert_eq!(old.id, upcoming.attachments[0].id);
        assert_eq!(old.file.caption, "caption 0");
        assert_eq!(
            upcoming.attachments[0].file.caption,
            "changed upcoming caption"
        );
        assert_eq!(upcoming.attachments[1].file.caption, "caption 1");
        let file_count: usize = store
            .db
            .query_row("SELECT COUNT(*) FROM file", [], |row| row.get(0))
            .unwrap();
        assert_eq!(file_count, files.len());
        store.due(next, |_, _, _| true).unwrap();
        let queued = store.candidates().unwrap();
        assert_eq!(
            queued[0].attachment.as_ref().unwrap().file.caption,
            "changed upcoming caption"
        );
    }

    #[test]
    fn migrating_old_captions_preserves_saved_files_and_missed_captions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy-captions.sqlite");
        let mut draft = input();
        draft.text.clear();
        let first = due(&draft, 0);
        let files = attachments();
        let mut store = Store::open(&path).unwrap();
        store
            .save(PROFILE, IDENTITY, &draft, &files, first - 1)
            .unwrap();
        store.due(first, |_, _, _| false).unwrap();
        store
            .db
            .execute_batch(
                "ALTER TABLE file ADD COLUMN caption TEXT NOT NULL DEFAULT '';
             UPDATE file SET caption=(SELECT caption FROM schedule_file WHERE file_id=file.id);
             ALTER TABLE schedule_file DROP COLUMN caption;
             ALTER TABLE part DROP COLUMN caption;",
            )
            .unwrap();
        drop(store);

        let store = Store::open(&path).unwrap();
        let saved = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        let missed = store.review(PROFILE, IDENTITY).unwrap().pop().unwrap();
        assert_eq!(saved.attachments[0].id, files[0].id);
        assert_eq!(saved.attachments[0].file.caption, "caption 0");
        assert_eq!(missed.attachments[1].id, files[1].id);
        assert_eq!(missed.attachments[1].file.caption, "caption 1");
    }

    #[test]
    fn an_unresolved_delivery_lookup_stays_uncertain_but_offers_an_explicit_retry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("lookups.sqlite");
        let mut draft = input();
        draft.text.clear();
        let at = due(&draft, 0);
        {
            let mut store = Store::open(&path).unwrap();
            store
                .save(PROFILE, IDENTITY, &draft, &attachments(), at - 10)
                .unwrap();
            store.due(at, |_, _, _| true).unwrap();
            let jobs = store.candidates().unwrap();
            claim_ack(&mut store, &jobs[0]);
            let jobs = store.candidates().unwrap();
            assert_eq!(jobs[0].position, 1);
            store.dispatch(&jobs[0]).unwrap();
            store.prepare(&jobs[0], "prepared-video-message").unwrap();
        }
        let mut store = Store::open(&path).unwrap();
        let review = store.review(PROFILE, IDENTITY).unwrap();
        assert_eq!(review[0].state, "uncertain");
        assert_eq!(review[0].time_zone, "UTC");

        // Each lookup that cannot confirm the send counts once.
        for _ in 0..MAX_LOOKUPS {
            let jobs = store.candidates().unwrap();
            assert_eq!(jobs[0].position, 1);
            assert!(jobs[0].reconciliation);
            store.finish(&jobs[0], Outcome::Unknown, true).unwrap();
        }
        let review = store.review(PROFILE, IDENTITY).unwrap();
        assert_eq!(
            review[0].state, "uncertain",
            "a send that may have been delivered must never read as a plain failure"
        );
        assert_eq!(review[0].checks, MAX_LOOKUPS);
        assert!(
            store.candidates().unwrap().is_empty(),
            "used-up lookups stop instead of repeating forever"
        );
        store
            .decide(
                PROFILE,
                IDENTITY,
                &review[0].occurrence_id,
                Action::Retry,
                true,
                at + 5,
            )
            .unwrap();
        let jobs = store.candidates().unwrap();
        assert_eq!(jobs[0].position, 1);
        assert!(
            !jobs[0].reconciliation,
            "an explicit retry sends again instead of looking the old key up"
        );
        assert!(jobs[0].message_id.is_none());
    }

    #[test]
    fn schedules_of_a_previously_linked_number_are_kept_but_left_alone() {
        const OTHER: &str = "18881234567@c.us";
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("linked.sqlite")).unwrap();
        let draft = input();
        let at = due(&draft, 0);
        store.save(PROFILE, IDENTITY, &draft, &[], at - 10).unwrap();
        store.link(PROFILE, OTHER).unwrap();
        assert!(store.deadlines().unwrap().is_empty());
        assert!(!store.due(at, |_, _, _| true).unwrap());
        assert!(store.pending_accounts().unwrap().is_empty());

        store.link(PROFILE, IDENTITY).unwrap();
        assert_eq!(store.deadlines().unwrap().len(), 1);
        assert!(store.due(at, |_, _, _| false).unwrap());
        assert_eq!(store.pending_accounts().unwrap()[0].count, 1);
        store.link(PROFILE, OTHER).unwrap();
        assert!(store.pending_accounts().unwrap().is_empty());
        assert_eq!(store.review(PROFILE, IDENTITY).unwrap().len(), 1);
    }

    #[test]
    fn an_uncertain_send_is_not_retryable_before_its_lookups_are_exhausted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("early-retry.sqlite");
        let mut draft = input();
        draft.text.clear();
        let at = due(&draft, 0);
        {
            let mut store = Store::open(&path).unwrap();
            store
                .save(PROFILE, IDENTITY, &draft, &attachments(), at - 10)
                .unwrap();
            store.due(at, |_, _, _| true).unwrap();
            let jobs = store.candidates().unwrap();
            claim_ack(&mut store, &jobs[0]);
            let jobs = store.candidates().unwrap();
            store.dispatch(&jobs[0]).unwrap();
            store.prepare(&jobs[0], "prepared-video-message").unwrap();
        }
        let mut store = Store::open(&path).unwrap();
        let review = store.review(PROFILE, IDENTITY).unwrap();
        assert_eq!(review[0].checks, 0);
        assert_eq!(
            store.decide(
                PROFILE,
                IDENTITY,
                &review[0].occurrence_id,
                Action::Retry,
                true,
                at + 5,
            ),
            Err("account_unavailable".into()),
            "the first lookups must be tried before a duplicate is even possible"
        );
        assert_eq!(
            store.decide(
                PROFILE,
                IDENTITY,
                &review[0].occurrence_id,
                Action::Skip,
                true,
                at + 6,
            ),
            Ok(())
        );
    }

    #[test]
    fn changing_only_the_clock_time_of_a_started_series_keeps_it_going() {
        let mut store = Store::open(Path::new(":memory:")).unwrap();
        let mut draft = input();
        draft.repeat = Some(Repeat {
            unit: Unit::Day,
            interval: 1,
            end_date: None,
            max_sends: None,
        });
        let first = due(&draft, 0);
        store
            .save(PROFILE, IDENTITY, &draft, &[], first - 1)
            .unwrap();
        store.due(first, |_, _, _| false).unwrap();
        let saved = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        assert_eq!(saved.successful_sends, 0);

        draft.id = Some(saved.id);
        draft.revision = Some(saved.revision);
        draft.local_at = "2030-01-01T10:00".into();
        // Later the same morning, the original 09:00 anchor is already past.
        let now = first + 60 * 60 * 1000;
        store.save(PROFILE, IDENTITY, &draft, &[], now).unwrap();
        let moved = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        assert_eq!(moved.local_at, "2030-01-01T10:00");
        let expected = Calendar::new(&draft.local_at, &draft.time_zone, draft.repeat.as_ref())
            .unwrap()
            .due(1)
            .unwrap();
        assert_eq!(moved.next_due_ms, Some(expected));
        assert_eq!(moved.successful_sends, 0);

        // Moving the clock earlier than the current time rolls forward to the
        // next occurrence rather than restarting the series or being rejected.
        draft.revision = Some(moved.revision);
        draft.local_at = "2030-01-01T08:00".into();
        store.save(PROFILE, IDENTITY, &draft, &[], now).unwrap();
        let earlier = store.schedules(PROFILE, IDENTITY).unwrap().pop().unwrap();
        let expected = Calendar::new(&draft.local_at, &draft.time_zone, draft.repeat.as_ref())
            .unwrap()
            .due(1)
            .unwrap();
        assert_eq!(earlier.next_due_ms, Some(expected));
        assert_eq!(earlier.successful_sends, 0);
    }
}
