//! Stories and read marks for chats the user reads as news.
//!
//! WhatsApp keeps one unread count per chat and clears it whenever the chat is
//! opened on any device. These marks belong to WhatRust instead: nothing that
//! happens in WhatsApp's own read state changes them. Each phone account of
//! each profile has its own SQLite file.
use crate::{bookmarks, lock};
use rusqlite::{functions::FunctionFlags, params, Connection, OptionalExtension, ToSql};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, Webview};

static GATE: Mutex<()> = Mutex::new(());
static REVISION: AtomicU64 = AtomicU64::new(1);

/// The only source today. RSS feeds would sit beside it under another name.
const SOURCE: &str = "whatsapp";
/// Written as the author of a mark, so a later mobile app can tell them apart.
const DEVICE: &str = "desktop";
const MAX_BATCH: usize = 500;
/// Tagging brings in every unread message at once, so it can be larger.
const MAX_TAGGED: usize = 5_000;
const MAX_PAGE: usize = 100;
const MAX_TEXT: usize = 70_000;
/// Older read stories are dropped beyond this many per chat. Saved and unread
/// stories always stay.
const KEEP_PER_CHAT: i64 = 5_000;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS news_source (
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  tagged INTEGER NOT NULL DEFAULT 1,
  read_before INTEGER NOT NULL DEFAULT 0,
  filled_to INTEGER NOT NULL DEFAULT 0,
  layout TEXT NOT NULL DEFAULT 'magazine',
  clear_count INTEGER NOT NULL DEFAULT 1,
  sort_order TEXT NOT NULL DEFAULT 'newest',
  scroll_read INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (source, source_id)
);
CREATE TABLE IF NOT EXISTS news_item (
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  link_title TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  read INTEGER NOT NULL,
  saved INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  changed_at INTEGER NOT NULL,
  changed_by TEXT NOT NULL,
  PRIMARY KEY (source, source_id, item_id)
);
CREATE INDEX IF NOT EXISTS news_item_time ON news_item(source, source_id, sent_at DESC, item_id DESC);
CREATE INDEX IF NOT EXISTS news_item_unread ON news_item(source, source_id) WHERE read=0;
CREATE INDEX IF NOT EXISTS news_item_expiry ON news_item(expires_at) WHERE expires_at IS NOT NULL;
";

#[derive(Clone, Debug, Deserialize)]
pub struct NewItem {
    id: String,
    sent_at: i64,
    kind: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    link: String,
    #[serde(default)]
    link_title: String,
    #[serde(default)]
    expires_at: Option<i64>,
    /// WhatsApp's star, when the page could read it.
    #[serde(default)]
    starred: Option<bool>,
}

#[derive(Deserialize)]
/// The last story already listed.
pub struct Cursor {
    sent_at: i64,
    id: String,
}

#[derive(Deserialize)]
pub struct NewsRequest {
    expected_identity: String,
    #[serde(default)]
    chat_id: String,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Action {
    Chats,
    /// Start reading a chat as news. `unread` is WhatsApp's count at that time.
    Tag {
        name: String,
        unread: usize,
        items: Vec<NewItem>,
    },
    Untag,
    Ingest {
        items: Vec<NewItem>,
        /// New stories sent at or after this start unread, however old.
        #[serde(default)]
        unread_from: Option<i64>,
    },
    List {
        filter: Filter,
        #[serde(default)]
        query: String,
        #[serde(default)]
        order: Order,
        after: Option<Cursor>,
        limit: usize,
    },
    Mark {
        ids: Vec<String>,
        read: bool,
    },
    MarkAll,
    /// Every message up to `at` has been collected.
    Filled {
        at: i64,
    },
    Save {
        id: String,
        saved: bool,
    },
    /// WhatsApp accepted a star change made for `Save`.
    Starred {
        id: String,
        starred: bool,
    },
    Remove {
        ids: Vec<String>,
    },
    Settings {
        layout: Option<Layout>,
        clear_count: Option<bool>,
        order: Option<Order>,
        scroll_read: Option<bool>,
    },
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Filter {
    Unread,
    All,
    Read,
    Saved,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Order {
    #[default]
    Newest,
    Oldest,
}

impl Order {
    fn name(self) -> &'static str {
        match self {
            Order::Newest => "newest",
            Order::Oldest => "oldest",
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Layout {
    Titles,
    Magazine,
    Cards,
    Expanded,
}

impl Layout {
    fn name(self) -> &'static str {
        match self {
            Layout::Titles => "titles",
            Layout::Magazine => "magazine",
            Layout::Cards => "cards",
            Layout::Expanded => "expanded",
        }
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Item {
    id: String,
    sent_at: i64,
    kind: String,
    text: String,
    author: String,
    link: String,
    link_title: String,
    read: bool,
    saved: bool,
}

#[derive(Debug, Serialize)]
pub struct Chat {
    chat_id: String,
    name: String,
    unread: i64,
    filled_to: i64,
    layout: String,
    clear_count: bool,
    order: String,
    /// In the expanded layout, stories are read once scrolled past.
    scroll_read: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct NewsReply {
    /// Grows with every request, since replies can reach the page out of order.
    revision: u64,
    /// Every tagged chat, so the page never works from a stale count.
    chats: Vec<Chat>,
    items: Vec<Item>,
    /// More stories match than were returned.
    more: bool,
    /// Ids that `mark_all` changed, for Undo.
    changed: Vec<String>,
}

fn fail(error: impl std::fmt::Display) -> String {
    format!("news_storage: {error}")
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn store_path(root: &Path, account: &str, identity: &str) -> PathBuf {
    let digest = Sha256::digest(identity.as_bytes());
    root.join("news")
        .join(account)
        .join(format!("{digest:x}.db"))
}

fn open(path: &Path) -> Result<Connection, String> {
    std::fs::create_dir_all(path.parent().ok_or("bad_path")?).map_err(fail)?;
    let connection = Connection::open(path).map_err(fail)?;
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(fail)?;
    connection
        .execute_batch("PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;")
        .map_err(fail)?;
    prepare(&connection)?;
    Ok(connection)
}

fn prepare(c: &Connection) -> Result<(), String> {
    // SQLite itself ignores case only in plain ASCII letters.
    c.create_scalar_function(
        "lowercase",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |row| Ok(row.get::<String>(0)?.to_lowercase()),
    )
    .map_err(fail)?;
    c.execute_batch(SCHEMA).map_err(fail)?;
    // Files from the first test build do not have these columns.
    for (name, kind) in [
        ("sort_order", "TEXT NOT NULL DEFAULT 'newest'"),
        ("scroll_read", "INTEGER NOT NULL DEFAULT 1"),
    ] {
        let present: bool = c
            .query_row(
                "SELECT COUNT(*)>0 FROM pragma_table_info('news_source') WHERE name=?1",
                [name],
                |row| row.get(0),
            )
            .map_err(fail)?;
        if !present {
            c.execute_batch(&format!("ALTER TABLE news_source ADD COLUMN {name} {kind}"))
                .map_err(fail)?;
        }
    }
    Ok(())
}

/// Only groups and channels can be read as news.
fn news_chat(id: &str) -> Option<String> {
    crate::todo::canonical_chat_id(id)
        .filter(|id| id.ends_with("@g.us") || id.ends_with("@newsletter"))
}

fn valid_id(id: &str, chat: &str) -> bool {
    id.len() <= 512
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
        && ["true_", "false_"].iter().any(|prefix| {
            id.strip_prefix(prefix)
                .and_then(|rest| rest.split_once('_'))
                .is_some_and(|(from, rest)| {
                    !rest.is_empty() && news_chat(from).as_deref() == Some(chat)
                })
        })
}

fn valid_kind(kind: &str) -> bool {
    matches!(
        kind,
        "text" | "image" | "video" | "gif" | "audio" | "document" | "poll" | "location" | "contact"
    )
}

fn cut(text: &str, max: usize) -> &str {
    let mut end = max.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn check_items(items: &[NewItem], chat: &str, max: usize) -> Result<(), String> {
    let valid = items.len() <= max
        && items.iter().all(|item| {
            valid_id(&item.id, chat)
                && valid_kind(&item.kind)
                && item.sent_at > 0
                && item.sent_at <= 253_402_300_799_999
        });
    if valid {
        Ok(())
    } else {
        Err("bad_request".into())
    }
}

fn check_ids(ids: &[String], chat: &str) -> Result<(), String> {
    // Undo of "Mark all read" sends back every story it changed.
    if ids.len() <= KEEP_PER_CHAT as usize * 2 && ids.iter().all(|id| valid_id(id, chat)) {
        Ok(())
    } else {
        Err("bad_request".into())
    }
}

fn tagged(c: &Connection, chat: &str) -> Result<Option<i64>, String> {
    c.query_row(
        "SELECT read_before FROM news_source WHERE source=?1 AND source_id=?2 AND tagged=1",
        params![SOURCE, chat],
        |row| row.get(0),
    )
    .optional()
    .map_err(fail)
}

/// Add or refresh stories. `read` decides the mark of a story seen for the
/// first time; the marks of known stories are never touched.
fn upsert(
    c: &Connection,
    chat: &str,
    items: &[NewItem],
    now: i64,
    read: impl Fn(&NewItem) -> bool,
) -> Result<(), String> {
    let mut statement = c
        .prepare_cached(
            "INSERT INTO news_item(source,source_id,item_id,sent_at,kind,text,author,link,link_title,
                                   expires_at,read,saved,starred,changed_at,changed_by)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12,?13,?14)
             ON CONFLICT(source,source_id,item_id) DO UPDATE SET
               kind=excluded.kind, text=excluded.text,
               author=CASE WHEN excluded.author='' THEN author ELSE excluded.author END,
               link=excluded.link, link_title=excluded.link_title,
               expires_at=excluded.expires_at,
               -- A star that differs from the last one seen was changed in
               -- WhatsApp. One that matches says nothing new, so a story saved
               -- here stays saved when WhatsApp cannot star it.
               saved=CASE WHEN ?15 IS NOT NULL AND ?15<>starred THEN ?15 ELSE saved END,
               changed_at=CASE WHEN ?15 IS NOT NULL AND ?15<>starred THEN excluded.changed_at ELSE changed_at END,
               changed_by=CASE WHEN ?15 IS NOT NULL AND ?15<>starred THEN 'whatsapp' ELSE changed_by END,
               starred=COALESCE(?15,starred)",
        )
        .map_err(fail)?;
    for item in items {
        if item.expires_at.is_some_and(|at| at <= now) {
            continue;
        }
        statement
            .execute(params![
                SOURCE,
                chat,
                item.id,
                item.sent_at,
                item.kind,
                cut(&item.text, MAX_TEXT),
                cut(&item.author, 200),
                cut(&item.link, 2048),
                cut(&item.link_title, 500),
                item.expires_at,
                item.id.starts_with("true_") || read(item),
                item.starred.unwrap_or(false),
                now,
                DEVICE,
                item.starred,
            ])
            .map_err(fail)?;
    }
    Ok(())
}

fn tag(
    c: &Connection,
    chat: &str,
    name: &str,
    unread: usize,
    items: &[NewItem],
    now: i64,
) -> Result<(), String> {
    // WhatsApp gives only a count: the newest that many incoming messages.
    let mut incoming: Vec<&NewItem> = items
        .iter()
        .filter(|item| !item.id.starts_with("true_"))
        .collect();
    incoming.sort_by(|a, b| b.sent_at.cmp(&a.sent_at).then_with(|| b.id.cmp(&a.id)));
    let fresh: std::collections::HashSet<&str> = incoming
        .iter()
        .take(unread)
        .map(|item| item.id.as_str())
        .collect();
    // Anything older that is loaded later starts read. Anything sent after the
    // newest known message is a new story even if it arrives before the save.
    let read_before = incoming.first().map_or(now, |item| item.sent_at);
    // A chat read as news before keeps its `filled_to`, so the next fill also
    // brings in what was sent in between.
    c.execute(
        "INSERT INTO news_source(source,source_id,name,tagged,read_before,filled_to) VALUES(?1,?2,?3,1,?4,?4)
         ON CONFLICT(source,source_id) DO UPDATE SET name=excluded.name, tagged=1,
           read_before=excluded.read_before",
        params![SOURCE, chat, cut(name, 400), read_before],
    )
    .map_err(fail)?;
    upsert(c, chat, items, now, |item| {
        !fresh.contains(item.id.as_str())
    })
}

fn prune(c: &Connection, chat: &str) -> Result<(), String> {
    c.execute(
        "DELETE FROM news_item WHERE source=?1 AND source_id=?2 AND read=1 AND saved=0 AND sent_at < (
           SELECT sent_at FROM news_item WHERE source=?1 AND source_id=?2
           ORDER BY sent_at DESC, item_id DESC LIMIT 1 OFFSET ?3)",
        params![SOURCE, chat, KEEP_PER_CHAT],
    )
    .map_err(fail)?;
    Ok(())
}

fn list(
    c: &Connection,
    chat: &str,
    filter: Filter,
    query: &str,
    order: Order,
    after: Option<&Cursor>,
    limit: usize,
) -> Result<(Vec<Item>, bool), String> {
    let limit = limit.clamp(1, MAX_PAGE);
    let mut sql = String::from(
        "SELECT item_id,sent_at,kind,text,author,link,link_title,read,saved FROM news_item
         WHERE source=? AND source_id=?",
    );
    let sought = cut(query.trim(), 200).to_lowercase();
    let fetch = limit as i64 + 1;
    let mut values: Vec<&dyn ToSql> = vec![&SOURCE, &chat];
    sql.push_str(match filter {
        Filter::Unread => " AND read=0",
        Filter::Read => " AND read=1",
        Filter::Saved => " AND saved=1",
        Filter::All => "",
    });
    if !sought.is_empty() {
        sql.push_str(" AND (instr(lowercase(text),?)>0 OR instr(lowercase(link_title),?)>0)");
        values.push(&sought);
        values.push(&sought);
    }
    let (past, direction) = match order {
        Order::Newest => ('<', "DESC"),
        Order::Oldest => ('>', "ASC"),
    };
    if let Some(cursor) = after {
        sql.push_str(&format!(" AND (sent_at,item_id) {past} (?,?)"));
        values.push(&cursor.sent_at);
        values.push(&cursor.id);
    }
    sql.push_str(&format!(
        " ORDER BY sent_at {direction}, item_id {direction} LIMIT ?"
    ));
    values.push(&fetch);
    let mut statement = c.prepare_cached(&sql).map_err(fail)?;
    let mut items = statement
        .query_map(values.as_slice(), |row| {
            Ok(Item {
                id: row.get(0)?,
                sent_at: row.get(1)?,
                kind: row.get(2)?,
                text: row.get(3)?,
                author: row.get(4)?,
                link: row.get(5)?,
                link_title: row.get(6)?,
                read: row.get(7)?,
                saved: row.get(8)?,
            })
        })
        .map_err(fail)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(fail)?;
    let more = items.len() > limit;
    items.truncate(limit);
    Ok((items, more))
}

fn chats(c: &Connection) -> Result<Vec<Chat>, String> {
    let mut statement = c
        .prepare_cached(
            "SELECT s.source_id, s.name, s.layout, s.clear_count, s.filled_to, s.sort_order, s.scroll_read,
                    (SELECT COUNT(*) FROM news_item i
                     WHERE i.source=s.source AND i.source_id=s.source_id AND i.read=0)
             FROM news_source s WHERE s.source=?1 AND s.tagged=1 ORDER BY s.source_id",
        )
        .map_err(fail)?;
    let rows = statement
        .query_map([SOURCE], |row| {
            Ok(Chat {
                chat_id: row.get(0)?,
                name: row.get(1)?,
                layout: row.get(2)?,
                clear_count: row.get(3)?,
                filled_to: row.get(4)?,
                order: row.get(5)?,
                scroll_read: row.get(6)?,
                unread: row.get(7)?,
            })
        })
        .map_err(fail)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(fail)
}

fn set_read(
    c: &Connection,
    chat: &str,
    ids: &[String],
    read: bool,
    now: i64,
) -> Result<(), String> {
    let mut statement = c
        .prepare_cached(
            "UPDATE news_item SET read=?4, changed_at=?5, changed_by=?6
             WHERE source=?1 AND source_id=?2 AND item_id=?3 AND read<>?4",
        )
        .map_err(fail)?;
    for id in ids {
        statement
            .execute(params![SOURCE, chat, id, read, now, DEVICE])
            .map_err(fail)?;
    }
    Ok(())
}

fn apply(
    c: &mut Connection,
    chat: Option<&str>,
    action: Action,
    now: i64,
) -> Result<NewsReply, String> {
    let transaction = c.transaction().map_err(fail)?;
    let mut reply = NewsReply {
        revision: REVISION.fetch_add(1, Ordering::Relaxed),
        ..Default::default()
    };
    transaction
        .execute(
            "DELETE FROM news_item WHERE expires_at IS NOT NULL AND expires_at<=?1",
            [now],
        )
        .map_err(fail)?;
    let c: &Connection = &transaction;
    if !matches!(action, Action::Chats) {
        let chat = chat.ok_or("bad_request")?;
        let read_before = tagged(c, chat)?;
        if read_before.is_none() && !matches!(action, Action::Tag { .. }) {
            return Err("not_tagged".into());
        }
        match action {
            Action::Chats => {}
            Action::Tag {
                name,
                unread,
                items,
            } => {
                check_items(&items, chat, MAX_TAGGED)?;
                // Tagging twice must not turn read stories unread again.
                if read_before.is_none() {
                    tag(c, chat, &name, unread, &items, now)?;
                }
            }
            Action::Untag => {
                // Marks and saved stories are kept for a later change of mind.
                c.execute(
                    "UPDATE news_source SET tagged=0 WHERE source=?1 AND source_id=?2",
                    params![SOURCE, chat],
                )
                .map_err(fail)?;
            }
            Action::Ingest { items, unread_from } => {
                check_items(&items, chat, MAX_BATCH)?;
                let limit = read_before
                    .unwrap_or(0)
                    .min(unread_from.unwrap_or(i64::MAX));
                upsert(c, chat, &items, now, |item| item.sent_at < limit)?;
                prune(c, chat)?;
            }
            Action::List {
                filter,
                query,
                order,
                after,
                limit,
            } => {
                (reply.items, reply.more) =
                    list(c, chat, filter, &query, order, after.as_ref(), limit)?;
            }
            Action::Mark { ids, read } => {
                check_ids(&ids, chat)?;
                set_read(c, chat, &ids, read, now)?;
            }
            Action::MarkAll => {
                let mut statement = c
                    .prepare(
                        "UPDATE news_item SET read=1, changed_at=?3, changed_by=?4
                         WHERE source=?1 AND source_id=?2 AND read=0 RETURNING item_id",
                    )
                    .map_err(fail)?;
                reply.changed = statement
                    .query_map(params![SOURCE, chat, now, DEVICE], |row| row.get(0))
                    .map_err(fail)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(fail)?;
            }
            Action::Filled { at } => {
                c.execute(
                    "UPDATE news_source SET filled_to=MAX(filled_to,?3) WHERE source=?1 AND source_id=?2",
                    params![SOURCE, chat, at],
                )
                .map_err(fail)?;
            }
            Action::Save { id, saved } => {
                c.execute(
                    "UPDATE news_item SET saved=?4, changed_at=?5, changed_by=?6
                     WHERE source=?1 AND source_id=?2 AND item_id=?3",
                    params![SOURCE, chat, id, saved, now, DEVICE],
                )
                .map_err(fail)?;
            }
            Action::Starred { id, starred } => {
                c.execute(
                    "UPDATE news_item SET starred=?4 WHERE source=?1 AND source_id=?2 AND item_id=?3",
                    params![SOURCE, chat, id, starred],
                )
                .map_err(fail)?;
            }
            Action::Remove { ids } => {
                check_ids(&ids, chat)?;
                for id in &ids {
                    c.execute(
                        // A deletion can name a group message without its sender.
                        "DELETE FROM news_item WHERE source=?1 AND source_id=?2
                         AND (item_id=?3 OR substr(item_id,1,length(?3)+1)=?3||'_')",
                        params![SOURCE, chat, id],
                    )
                    .map_err(fail)?;
                }
            }
            Action::Settings {
                layout,
                clear_count,
                order,
                scroll_read,
            } => {
                c.execute(
                    "UPDATE news_source SET layout=COALESCE(?3,layout), clear_count=COALESCE(?4,clear_count),
                       sort_order=COALESCE(?5,sort_order), scroll_read=COALESCE(?6,scroll_read)
                     WHERE source=?1 AND source_id=?2",
                    params![
                        SOURCE,
                        chat,
                        layout.map(Layout::name),
                        clear_count,
                        order.map(Order::name),
                        scroll_read,
                    ],
                )
                .map_err(fail)?;
            }
        }
    }
    reply.chats = chats(c)?;
    transaction.commit().map_err(fail)?;
    Ok(reply)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn news(
    window: Webview,
    app: AppHandle,
    request: NewsRequest,
) -> Result<NewsReply, String> {
    let generation = lock::unlocked_generation(&app)?;
    let account = bookmarks::profile(&window, &app)?;
    let who = bookmarks::news_identity(&window).await?;
    if who.0 != request.expected_identity
        || bookmarks::profile(&window, &app)? != account
        || bookmarks::news_identity(&window).await? != who
    {
        return Err("bad_request".into());
    }
    let _guard = lock::guard(&GATE);
    lock::require_generation(&app, generation)?;
    if bookmarks::profile(&window, &app)? != account {
        return Err("forbidden".into());
    }
    let root = app.path().app_data_dir().map_err(fail)?;
    let path = store_path(&root, &account, &who.0);
    // Nothing is written to disk for people who never use the reader.
    if matches!(request.action, Action::Chats) {
        crate::news_mail::clean_old(&app);
    }
    if matches!(request.action, Action::Chats) && !path.exists() {
        return Ok(NewsReply {
            revision: REVISION.fetch_add(1, Ordering::Relaxed),
            ..Default::default()
        });
    }
    let mut connection = open(&path)?;
    apply(
        &mut connection,
        news_chat(&request.chat_id).as_deref(),
        request.action,
        now_ms(),
    )
}

fn delete_account_data(root: &Path, account: &str) -> Result<(), String> {
    if !crate::todo::valid_account_id(account) {
        return Err("bad_account".into());
    }
    let path = root.join("news").join(account);
    match std::fs::remove_dir_all(&path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("Could not remove news {}: {error}", path.display()))
        }
        _ => Ok(()),
    }
}

pub fn delete_account(app: &AppHandle, account: &str) -> Result<(), String> {
    let _guard = lock::guard(&GATE);
    crate::news_mail::delete_all(app);
    let root = app.path().app_data_dir().map_err(fail)?;
    delete_account_data(&root, account)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHAT: &str = "120363001@newsletter";
    const NOW: i64 = 1_800_000_000_000;

    fn item(n: i64) -> NewItem {
        NewItem {
            id: format!("false_{CHAT}_MESSAGE{n:04}"),
            sent_at: NOW - 1_000_000 + n * 1000,
            kind: "text".into(),
            text: format!("Story {n}"),
            author: String::new(),
            link: String::new(),
            link_title: String::new(),
            expires_at: None,
            starred: Some(false),
        }
    }

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        prepare(&c).unwrap();
        c
    }

    fn run(c: &mut Connection, action: Action) -> NewsReply {
        apply(c, Some(CHAT), action, NOW).unwrap()
    }

    fn start(c: &mut Connection, unread: usize, items: Vec<NewItem>) -> NewsReply {
        run(
            c,
            Action::Tag {
                name: "Harbor".into(),
                unread,
                items,
            },
        )
    }

    fn texts(c: &mut Connection, filter: Filter) -> Vec<String> {
        let action = Action::List {
            filter,
            query: String::new(),
            order: Order::Newest,
            after: None,
            limit: 100,
        };
        run(c, action).items.into_iter().map(|i| i.text).collect()
    }

    #[test]
    fn whatsapps_unread_messages_start_unread_and_older_ones_read() {
        let mut c = db();
        let mut own = item(9);
        own.id = format!("true_{CHAT}_OWNMESSAGE");
        let reply = start(&mut c, 2, vec![item(1), item(3), own, item(2)]);
        assert_eq!(reply.chats[0].unread, 2);
        assert_eq!(texts(&mut c, Filter::Unread), ["Story 3", "Story 2"]);
        // An older page loaded later is history; a later message is a story.
        run(
            &mut c,
            Action::Ingest {
                items: vec![item(0), item(4)],
                unread_from: None,
            },
        );
        assert_eq!(
            texts(&mut c, Filter::Unread),
            ["Story 4", "Story 3", "Story 2"]
        );
        assert_eq!(texts(&mut c, Filter::All).len(), 6);
    }

    #[test]
    fn repeated_and_edited_messages_keep_one_item_and_its_marks() {
        let mut c = db();
        start(&mut c, 2, vec![item(1), item(2)]);
        let ids = vec![item(1).id];
        run(
            &mut c,
            Action::Mark {
                ids: ids.clone(),
                read: true,
            },
        );
        let mut edited = item(1);
        edited.text = "Corrected".into();
        run(
            &mut c,
            Action::Ingest {
                items: vec![item(2), edited, item(2)],
                unread_from: None,
            },
        );
        assert_eq!(texts(&mut c, Filter::Read), ["Corrected"]);
        assert_eq!(texts(&mut c, Filter::All).len(), 2);
        run(&mut c, Action::Mark { ids, read: false });
        // Tagging again must not reset anything.
        start(&mut c, 0, vec![item(1), item(2)]);
        assert_eq!(texts(&mut c, Filter::Unread).len(), 2);
    }

    #[test]
    fn mark_all_reports_what_it_changed_so_undo_restores_exactly_that() {
        let mut c = db();
        start(&mut c, 2, vec![item(1), item(2), item(3)]);
        let reply = run(&mut c, Action::MarkAll);
        assert_eq!(reply.changed.len(), 2);
        assert_eq!(reply.chats[0].unread, 0);
        run(
            &mut c,
            Action::Mark {
                ids: reply.changed,
                read: false,
            },
        );
        assert_eq!(texts(&mut c, Filter::Unread), ["Story 3", "Story 2"]);
    }

    #[test]
    fn saved_follows_whatsapps_star_only_when_the_star_changes() {
        let mut c = db();
        start(&mut c, 0, vec![item(1), item(2)]);
        let id = item(1).id;
        run(
            &mut c,
            Action::Save {
                id: id.clone(),
                saved: true,
            },
        );
        // WhatsApp refused the star, so it still reports none.
        run(
            &mut c,
            Action::Ingest {
                items: vec![item(1)],
                unread_from: None,
            },
        );
        assert_eq!(texts(&mut c, Filter::Saved), ["Story 1"]);
        run(&mut c, Action::Starred { id, starred: true });
        // Unstarred on the phone, and another one starred there.
        let mut other = item(2);
        other.starred = Some(true);
        run(
            &mut c,
            Action::Ingest {
                items: vec![item(1), other],
                unread_from: None,
            },
        );
        assert_eq!(texts(&mut c, Filter::Saved), ["Story 2"]);
        let mut unknown = item(2);
        unknown.starred = None;
        run(
            &mut c,
            Action::Ingest {
                items: vec![unknown],
                unread_from: None,
            },
        );
        assert_eq!(texts(&mut c, Filter::Saved), ["Story 2"]);
    }

    #[test]
    fn deleted_and_expired_messages_leave_the_reader() {
        let mut c = db();
        let mut gone = item(3);
        gone.expires_at = Some(NOW + 1000);
        let mut late = item(4);
        late.expires_at = Some(NOW - 1);
        start(&mut c, 9, vec![item(1), item(2), gone, late]);
        assert_eq!(texts(&mut c, Filter::All).len(), 3);
        run(
            &mut c,
            Action::Remove {
                ids: vec![item(2).id],
            },
        );
        let mut signed = item(5);
        signed.id.push_str("_15550001@c.us");
        run(
            &mut c,
            Action::Ingest {
                items: vec![signed],
                unread_from: None,
            },
        );
        run(
            &mut c,
            Action::Remove {
                ids: vec![item(5).id],
            },
        );
        let reply = apply(&mut c, None, Action::Chats, NOW + 2000).unwrap();
        assert_eq!(reply.chats[0].unread, 1);
        assert_eq!(texts(&mut c, Filter::All), ["Story 1"]);
    }

    #[test]
    fn pages_continue_without_gaps_when_times_are_equal() {
        let mut c = db();
        let mut items: Vec<_> = (0..7).map(item).collect();
        for item in &mut items {
            item.sent_at = NOW - 5;
        }
        start(&mut c, 0, items);
        let mut seen = std::collections::HashSet::new();
        let mut after = None;
        loop {
            let reply = run(
                &mut c,
                Action::List {
                    filter: Filter::All,
                    query: String::new(),
                    order: Order::Newest,
                    after,
                    limit: 3,
                },
            );
            let last = reply.items.last().unwrap();
            after = Some(Cursor {
                sent_at: last.sent_at,
                id: last.id.clone(),
            });
            for item in &reply.items {
                assert!(seen.insert(item.id.clone()));
            }
            if !reply.more {
                break;
            }
        }
        assert_eq!(seen.len(), 7);
    }

    #[test]
    fn oldest_first_starts_at_the_oldest_story_and_pages_forward() {
        let mut c = db();
        let mut items: Vec<_> = (1..8).map(item).collect();
        items[3].sent_at = items[2].sent_at;
        start(&mut c, 7, items);
        run(
            &mut c,
            Action::Mark {
                ids: vec![item(1).id],
                read: true,
            },
        );
        let (mut seen, mut after) = (Vec::new(), None);
        loop {
            let reply = run(
                &mut c,
                Action::List {
                    filter: Filter::Unread,
                    query: String::new(),
                    order: Order::Oldest,
                    after,
                    limit: 2,
                },
            );
            after = reply.items.last().map(|last| Cursor {
                sent_at: last.sent_at,
                id: last.id.clone(),
            });
            seen.extend(reply.items.into_iter().map(|i| i.text));
            if !reply.more {
                break;
            }
        }
        assert_eq!(
            seen,
            ["Story 2", "Story 3", "Story 4", "Story 5", "Story 6", "Story 7"]
        );
    }

    #[test]
    fn a_file_from_the_first_test_build_gains_the_order_and_keeps_its_marks() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch(&SCHEMA.replace(
            "  sort_order TEXT NOT NULL DEFAULT 'newest',\n  scroll_read INTEGER NOT NULL DEFAULT 1,\n",
            "",
        ))
            .unwrap();
        c.execute_batch(&format!(
            "INSERT INTO news_source(source,source_id,layout) VALUES('whatsapp','{CHAT}','cards')"
        ))
        .unwrap();
        prepare(&c).unwrap();
        prepare(&c).unwrap();
        let chat = &run(&mut c, Action::Chats).chats[0];
        assert_eq!((&*chat.layout, &*chat.order), ("cards", "newest"));
        assert!(chat.scroll_read);
        let action = Action::Settings {
            layout: Some(Layout::Expanded),
            clear_count: None,
            order: Some(Order::Oldest),
            scroll_read: Some(false),
        };
        let chat = &run(&mut c, action).chats[0];
        assert_eq!((&*chat.layout, &*chat.order), ("expanded", "oldest"));
        assert!(!chat.scroll_read);
    }

    #[test]
    fn a_missed_backlog_comes_in_unread_without_touching_known_marks() {
        let mut c = db();
        start(&mut c, 1, vec![item(4), item(5)]);
        run(
            &mut c,
            Action::Ingest {
                items: (1..6).map(item).collect(),
                unread_from: Some(item(2).sent_at),
            },
        );
        assert_eq!(
            texts(&mut c, Filter::Unread),
            ["Story 5", "Story 3", "Story 2"]
        );
        assert_eq!(texts(&mut c, Filter::Read), ["Story 4", "Story 1"]);
    }

    #[test]
    fn search_treats_wildcards_as_text() {
        let mut c = db();
        let mut percent = item(2);
        percent.text = "Up 50% today".into();
        start(&mut c, 0, vec![item(1), percent]);
        let mut find = |query: &str| {
            let action = Action::List {
                filter: Filter::All,
                query: query.into(),
                order: Order::Newest,
                after: None,
                limit: 10,
            };
            run(&mut c, action).items.len()
        };
        assert_eq!(find("0%"), 1);
        assert_eq!(find("story"), 1);
        assert_eq!(find("%"), 1);
        assert_eq!(find(" "), 2);
    }

    #[test]
    fn search_ignores_case_beyond_plain_letters() {
        let mut c = db();
        let mut loud = item(2);
        loud.text = "ELEIÇÃO CONFIRMADA".into();
        let mut linked = item(3);
        linked.link_title = "Выборы завтра".into();
        start(&mut c, 0, vec![item(1), loud, linked]);
        for query in ["eleição", "Eleição", "выборы", "ВЫБОРЫ"] {
            let action = Action::List {
                filter: Filter::All,
                query: query.into(),
                order: Order::Newest,
                after: None,
                limit: 10,
            };
            assert_eq!(run(&mut c, action).items.len(), 1, "{query}");
        }
    }

    #[test]
    fn tagging_again_still_fills_what_was_sent_in_between() {
        let mut c = db();
        let known = start(&mut c, 0, vec![item(1)]).chats[0].filled_to;
        run(&mut c, Action::Untag);
        let reply = start(&mut c, 0, vec![item(9)]);
        assert_eq!(reply.chats[0].filled_to, known);
        let between = Action::Ingest {
            items: vec![item(5)],
            unread_from: None,
        };
        assert_eq!(run(&mut c, between).chats[0].unread, 0);
        assert_eq!(texts(&mut c, Filter::All).len(), 3);
    }

    #[test]
    fn untagging_hides_the_chat_but_keeps_marks_for_later() {
        let mut c = db();
        start(&mut c, 1, vec![item(1), item(2)]);
        assert!(run(&mut c, Action::Untag).chats.is_empty());
        assert_eq!(
            apply(
                &mut c,
                Some(CHAT),
                Action::Ingest {
                    items: vec![],
                    unread_from: None
                },
                NOW
            )
            .unwrap_err(),
            "not_tagged"
        );
        let reply = start(&mut c, 0, vec![item(1), item(2), item(3)]);
        assert_eq!(reply.chats[0].unread, 1);
        assert_eq!(texts(&mut c, Filter::Unread), ["Story 2"]);
    }

    #[test]
    fn rejects_other_chats_and_foreign_message_ids() {
        assert_eq!(news_chat("1-2@g.us").as_deref(), Some("1-2@g.us"));
        assert!(news_chat("15551234567@c.us").is_none());
        assert!(news_chat("status@broadcast").is_none());
        assert!(valid_id(&item(1).id, CHAT));
        assert!(!valid_id(&item(1).id, "1-2@g.us"));
        assert!(!valid_id("MESSAGE0001", CHAT));
        let mut c = db();
        let mut bad = item(1);
        bad.kind = "script".into();
        assert!(apply(
            &mut c,
            Some(CHAT),
            Action::Tag {
                name: String::new(),
                unread: 0,
                items: vec![bad]
            },
            NOW
        )
        .is_err());
    }

    #[test]
    fn request_reads_the_page_format_and_requires_an_identity() {
        let request: NewsRequest = serde_json::from_value(serde_json::json!({
            "action": "list", "expected_identity": "1@c.us", "chat_id": CHAT,
            "filter": "unread", "order": "oldest", "after": null, "limit": 40
        }))
        .unwrap();
        assert!(matches!(
            request.action,
            Action::List {
                filter: Filter::Unread,
                limit: 40,
                ..
            }
        ));
        assert!(
            serde_json::from_value::<NewsRequest>(serde_json::json!({"action": "chats"})).is_err()
        );
    }

    #[test]
    fn marks_survive_reopening_and_stay_with_their_account() {
        let dir = tempfile::tempdir().unwrap();
        let path = store_path(dir.path(), "default", "1@c.us");
        let mut c = open(&path).unwrap();
        start(&mut c, 1, vec![item(1), item(2)]);
        drop(c);
        assert_eq!(
            texts(&mut open(&path).unwrap(), Filter::Unread),
            ["Story 2"]
        );
        let relinked = store_path(dir.path(), "default", "2@c.us");
        assert!(chats(&open(&relinked).unwrap()).unwrap().is_empty());
        let other = store_path(dir.path(), "acct-1", "1@c.us");
        open(&other).unwrap();
        assert!(delete_account_data(dir.path(), "../acct-1").is_err());
        delete_account_data(dir.path(), "default").unwrap();
        delete_account_data(dir.path(), "default").unwrap();
        assert!(!path.exists() && other.exists());
    }

    #[test]
    fn pruning_keeps_unread_and_saved_stories() {
        let mut c = db();
        start(&mut c, 0, vec![item(1), item(2), item(3)]);
        c.execute(
            "WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM n WHERE i<5010)
             INSERT INTO news_item(source,source_id,item_id,sent_at,kind,text,read,changed_at,changed_by)
             SELECT ?1,?2,'false_x_'||i,?3+i,'text','bulk',1,0,'' FROM n",
            params![SOURCE, CHAT, NOW],
        )
        .unwrap();
        run(
            &mut c,
            Action::Mark {
                ids: vec![item(1).id],
                read: false,
            },
        );
        run(
            &mut c,
            Action::Save {
                id: item(2).id,
                saved: true,
            },
        );
        run(
            &mut c,
            Action::Ingest {
                items: vec![],
                unread_from: None,
            },
        );
        assert_eq!(texts(&mut c, Filter::Unread), ["Story 1"]);
        assert_eq!(texts(&mut c, Filter::Saved), ["Story 2"]);
        let total: i64 = c
            .query_row("SELECT COUNT(*) FROM news_item", [], |row| row.get(0))
            .unwrap();
        assert_eq!(total, KEEP_PER_CHAT + 1 + 2);
    }
}
