//! Find the message immediately after the one being played in the same chat.
use super::{
    held_from_card, local_popup, message_token, millis, plausible_id, popups, select_card_message,
    shown_body, shown_name, Card,
};
use crate::{integration, lock};
use serde::Deserialize;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

const ERROR: &str = "Could not continue voice playback. Select the next note to play it.";

pub(super) struct PendingNext {
    label: String,
    account: String,
    tx: oneshot::Sender<Result<Option<NextVoice>, ()>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NextVoice {
    msg_id: String,
    chat_id: String,
    sender_name: String,
    body: String,
    seconds: u32,
    at_ms: u64,
}

fn select_next(card: &mut Card, next: NextVoice) -> Result<(String, bool), String> {
    if next.chat_id != card.chat_id
        || !plausible_id(&next.msg_id)
        || message_token(&next.msg_id) == message_token(&card.msg_id)
    {
        card.voice_active = false;
        return Err(ERROR.into());
    }
    let existing = card
        .history
        .iter()
        .find(|item| message_token(&item.msg_id) == message_token(&next.msg_id))
        .map(|item| (item.msg_id.clone(), item.order > card.message_order));
    let (selected_id, inserted) = if let Some((id, later)) = existing {
        if !later {
            card.voice_active = false;
            return Err(ERROR.into());
        }
        (id, false)
    } else {
        let order = card.message_order.saturating_add(1);
        for item in &mut card.history {
            if item.order >= order {
                item.order = item.order.saturating_add(1);
            }
        }
        let mut item = held_from_card(card);
        item.msg_id = next.msg_id.clone();
        item.sender_name = shown_name(&next.sender_name);
        item.body = shown_body(&next.body);
        item.preview.clear();
        item.voice = true;
        item.video = false;
        item.seconds = next.seconds.min(3600);
        item.at_ms = millis(next.at_ms);
        item.order = order;
        // This note was fetched for playback, not because it triggered an alert.
        item.mentions = false;
        item.replies = false;
        item.direct = false;
        item.everyone = false;
        card.history.push(item);
        (next.msg_id, true)
    };
    if !card
        .history
        .iter()
        .any(|item| item.msg_id == selected_id && item.voice)
        || !select_card_message(card, &selected_id)
    {
        card.voice_active = false;
        return Err(ERROR.into());
    }
    super::cap_history(&mut card.history);
    card.voice_active = true;
    card.selection_revision = card.selection_revision.saturating_add(1);
    Ok((selected_id, inserted))
}

pub(super) fn clear(app: &AppHandle, label: &str) {
    let state = popups(app);
    let mut pending = lock::guard(&state.voice_next);
    pending.retain(|_, item| item.label != label);
}

fn stop_if_current(app: &AppHandle, label: &str, message: &str) {
    let state = popups(app);
    let mut inner = lock::guard(&state.inner);
    if let Some(card) = inner.cards.get_mut(label) {
        if card.msg_id == message {
            card.voice_active = false;
        }
    }
}

#[tauri::command]
pub async fn mention_voice_advance(
    window: tauri::Webview,
    app: AppHandle,
    msg_id: String,
) -> Result<Option<String>, String> {
    if !local_popup(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let label = window.label().to_owned();
    let (account, chat, identity) = {
        let state = popups(&app);
        let inner = lock::guard(&state.inner);
        let card = inner.cards.get(&label).ok_or("closed")?;
        if !card.voice_active || !card.voice || card.msg_id != msg_id {
            return Ok(None);
        }
        (
            card.account_label.clone(),
            card.chat_id.clone(),
            card.identity_address.clone(),
        )
    };
    let request = popups(&app)
        .next_voice
        .fetch_add(1, Ordering::Relaxed)
        .to_string();
    let (tx, rx) = oneshot::channel();
    {
        let state = popups(&app);
        lock::guard(&state.voice_next).insert(
            request.clone(),
            PendingNext {
                label: label.clone(),
                account: account.clone(),
                tx,
            },
        );
    }
    let script = format!(
        "window.__whatrustMentionNextVoice&&window.__whatrustMentionNextVoice({},{},{},{})",
        serde_json::to_string(&chat).unwrap(),
        serde_json::to_string(&msg_id).unwrap(),
        serde_json::to_string(&request).unwrap(),
        serde_json::to_string(&identity).unwrap()
    );
    if !app
        .get_webview(&account)
        .is_some_and(|view| view.eval(script).is_ok())
    {
        let state = popups(&app);
        lock::guard(&state.voice_next).remove(&request);
        stop_if_current(&app, &label, &msg_id);
        return Err(ERROR.into());
    }
    let result = tokio::time::timeout(Duration::from_secs(12), rx).await;
    {
        let state = popups(&app);
        lock::guard(&state.voice_next).remove(&request);
    }
    let next = match result {
        Ok(Ok(Ok(value))) => value,
        Ok(Err(_)) => return Ok(None), // The popup or playback was cancelled.
        _ => {
            stop_if_current(&app, &label, &msg_id);
            return Err(ERROR.into());
        }
    };
    let state = popups(&app);
    let mut inner = lock::guard(&state.inner);
    let still_active = inner.cards.get(&label).is_some_and(|card| {
        card.voice_active
            && card.voice
            && card.msg_id == msg_id
            && card.chat_id == chat
            && card.account_label == account
    });
    if !still_active {
        return Ok(None);
    }
    let Some(next) = next else {
        if let Some(card) = inner.cards.get_mut(&label) {
            card.voice_active = false;
        }
        return Ok(None);
    };
    let (selected_id, inserted) = select_next(inner.cards.get_mut(&label).ok_or("closed")?, next)?;
    if inserted {
        inner.next_message = inner.next_message.saturating_add(1);
    }
    Ok(Some(selected_id))
}

#[tauri::command]
pub fn mention_voice_next_done(
    window: tauri::Webview,
    app: AppHandle,
    request: String,
    next: Option<NextVoice>,
    failed: bool,
) -> Result<(), String> {
    integration::remote(&window)?;
    lock::require_unlocked(&app)?;
    let state = popups(&app);
    let mut pending = lock::guard(&state.voice_next);
    if pending
        .get(&request)
        .is_some_and(|item| item.account == window.label())
    {
        if let Some(item) = pending.remove(&request) {
            let _ = item.tx.send(if failed { Err(()) } else { Ok(next) });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{card_from_held, merge_card, Held};
    use super::{select_next, NextVoice};
    use std::time::Instant;

    fn note(id: &str, order: u64) -> Held {
        Held {
            account_label: "wa-default".into(),
            identity: None,
            identity_address: None,
            chat_id: "1@g.us".into(),
            msg_id: id.into(),
            chat_name: "Family".into(),
            sender_name: "Ada".into(),
            body: String::new(),
            preview: String::new(),
            voice: true,
            video: false,
            seconds: 5,
            at_ms: 1000,
            account_name: String::new(),
            mentions: true,
            replies: false,
            direct: false,
            everyone: false,
            queued: Instant::now(),
            order,
        }
    }

    fn next(id: &str, chat: &str) -> NextVoice {
        NextVoice {
            msg_id: id.into(),
            chat_id: chat.into(),
            sender_name: "Ada".into(),
            body: String::new(),
            seconds: 6,
            at_ms: 1001,
        }
    }

    #[test]
    fn unalerted_next_note_is_inserted_before_later_queued_messages() {
        let mut card = card_from_held(note("false_1@g.us_first", 1), false);
        card.voice_active = true;
        assert!(!merge_card(&mut card, note("false_1@g.us_third", 2), false));
        let (selected, inserted) =
            select_next(&mut card, next("false_1@g.us_second", "1@g.us")).unwrap();
        assert!(inserted);
        assert_eq!(selected, "false_1@g.us_second");
        assert!(card.voice_active);
        assert_eq!(
            card.history
                .iter()
                .map(|item| (item.msg_id.as_str(), item.order))
                .collect::<Vec<_>>(),
            vec![("false_1@g.us_first", 1), ("false_1@g.us_third", 3)]
        );
        let (_, inserted) = select_next(&mut card, next("false_1@g.us_third", "1@g.us")).unwrap();
        assert!(!inserted);
        assert_eq!(card.msg_id, "false_1@g.us_third");
    }

    #[test]
    fn next_note_cannot_cross_chats_or_repeat_an_earlier_note() {
        let mut card = card_from_held(note("false_1@g.us_first", 1), false);
        card.voice_active = true;
        assert!(select_next(&mut card, next("false_2@g.us_other", "2@g.us")).is_err());
        assert!(!card.voice_active);
        card.voice_active = true;
        select_next(&mut card, next("false_1@g.us_second", "1@g.us")).unwrap();
        assert!(select_next(&mut card, next("false_1@g.us_first", "1@g.us")).is_err());
        assert!(!card.voice_active);
    }
}
