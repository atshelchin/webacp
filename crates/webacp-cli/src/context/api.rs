//! `_webacp/context` and `_webacp/context/item`: a conversation's context
//! for a page (`docs/PROTOCOL.md` §3.16).
//!
//! A page asks about a conversation of its own app. What it gets depends on
//! what it is: a page that may manage this computer reads everything; any
//! other page gets every item's author, kind, name and size, and the text of
//! what it handled itself or was shown, but not the text of what the agent
//! and this computer's own files added (the system prompt, skills,
//! instruction files, memory). A site's page is itself one of the parties
//! that put things into the context: the person's own files are not for it
//! to read.

use std::path::Path;

use serde_json::{Value, json};

use super::account::{self, Account, Author, Item};
use super::scan::{self, Level};
use super::{claude, codex, ledger};

/// Why a request was not answered.
pub enum Refused {
    /// The request is wrong.
    Invalid(String),
    /// This page may not have it.
    Denied(String),
}

/// Items one answer lists at most.
const PAGE: usize = 2_000;
/// Characters of an item's text one answer carries at most.
const TEXT: usize = 2_000_000;
/// Characters of an item's start in a listing.
const START: usize = 160;

/// The authors, in the order a page lists them.
const AUTHORS: [Author; 8] = [
    Author::Agent,
    Author::Webacp,
    Author::App,
    Author::Installed,
    Author::World,
    Author::You,
    Author::Model,
    Author::Unknown,
];

/// Whether a page that may not manage this computer reads an author's text.
fn open_to_apps(author: Author) -> bool {
    !matches!(author, Author::Agent | Author::Installed | Author::Unknown)
}

/// The account of the conversation `params` name, in the app folder `dir`.
fn account_of(dir: &Path, params: &Value) -> Result<Account, Refused> {
    let session = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| Refused::Invalid("`sessionId` is required".into()))?;
    // Only a conversation this app held: an agent's session files hold
    // every project's.
    let conversations = dir.join(".webacp/conversations");
    let entry = crate::workspace::record::entry(&conversations, session).ok_or_else(|| {
        Refused::Invalid(format!("No conversation {session:?} in this app's folder"))
    })?;
    let agent = entry["agent"].as_str().unwrap_or_default().to_string();
    let mut relayed = ledger::read(dir, session);
    if !entry["task"].is_null() {
        relayed.nobody_typed();
    }
    let wanted = params.get("request").and_then(Value::as_u64);
    match agent.as_str() {
        "claude" => {
            let read = claude::locate(session).and_then(|file| claude::Session::read(&file).ok());
            if let Some(read) = read.filter(|read| read.len() > 0) {
                let index = match wanted {
                    Some(number) if number >= 1 && number as usize <= read.len() => {
                        number as usize - 1
                    }
                    Some(_) => {
                        return Err(Refused::Invalid(format!(
                            "This conversation has requests 1 to {}",
                            read.len()
                        )));
                    }
                    None => read.len() - 1,
                };
                if let Some(account) = account::of_claude(&read, index, &relayed) {
                    return Ok(account);
                }
            }
        }
        "codex" => {
            if let Some(read) = codex::locate(session).and_then(|f| codex::Rollout::read(&f).ok())
                && !read.items.is_empty()
            {
                return Ok(account::of_codex(&read, &relayed));
            }
        }
        _ => {}
    }
    Ok(account::of_relayed(agent, &relayed))
}

/// A rough count of the tokens of `text`: four Latin characters to one,
/// one for each other character (a CJK character is about one).
fn rough_tokens(text: &str) -> f64 {
    let ascii = text.bytes().filter(u8::is_ascii).count();
    let other = text.chars().filter(|c| !c.is_ascii()).count();
    ascii as f64 / 4.0 + other as f64
}

/// Each item's share of tokens: rough counts, scaled to what the model
/// counted for the whole request where the agent says (the answer to the
/// request is not in that count; it is scaled the same).
fn tokens(account: &Account) -> Vec<u64> {
    let rough: Vec<f64> = account
        .items
        .iter()
        .map(|i| rough_tokens(&i.text))
        .collect();
    let sum: f64 = account
        .items
        .iter()
        .zip(&rough)
        .filter(|(item, _)| !item.answer)
        .map(|(_, rough)| rough)
        .sum();
    let scale = match account.input_tokens {
        Some(counted) if sum > 0.0 => counted as f64 / sum,
        _ => 1.0,
    };
    rough
        .into_iter()
        .map(|t| (t * scale).round() as u64)
        .collect()
}

fn start_of(text: &str) -> String {
    let mut start: String = text
        .chars()
        .take(START)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if text.chars().nth(START).is_some() {
        start.push('…');
    }
    start
}

fn header(id: usize, item: &Item, tokens: u64, found: &[scan::Finding], readable: bool) -> Value {
    // Each rule once, at its worst.
    let mut rules: Vec<(&str, Level)> = Vec::new();
    for finding in found {
        match rules.iter_mut().find(|(rule, _)| *rule == finding.rule) {
            Some((_, level)) => *level = (*level).max(finding.level),
            None => rules.push((finding.rule, finding.level)),
        }
    }
    json!({
        "id": id,
        "author": item.author,
        "kind": item.kind,
        "title": item.title,
        "detail": item.detail,
        "label": item.label,
        "bytes": item.text.len(),
        "tokens": tokens,
        "since": item.since,
        "shown": item.shown,
        "sealed": item.sealed,
        "answer": item.answer,
        "readable": readable,
        "start": if readable { start_of(&item.text) } else { String::new() },
        "findings": rules.iter().map(|(rule, level)| json!({ "rule": rule, "level": level })).collect::<Vec<_>>(),
    })
}

/// `_webacp/context {sessionId, request?, offset?, limit?}`: the account of
/// a conversation, its items listed without their text.
pub fn summary(dir: &Path, params: &Value, full: bool) -> Result<Value, Refused> {
    Ok(summarize(&account_of(dir, params)?, params, full))
}

/// An account as a page is told it: `full` for a page that reads all.
pub(super) fn summarize(account: &Account, params: &Value, full: bool) -> Value {
    let tokens = tokens(account);
    let found: Vec<Vec<scan::Finding>> = account
        .items
        .iter()
        .map(|item| scan::scan(item.author, &item.text))
        .collect();
    let authors: Vec<Value> = AUTHORS
        .iter()
        .filter_map(|author| {
            let mine = || {
                account
                    .items
                    .iter()
                    .enumerate()
                    .filter(|(_, item)| item.author == *author)
            };
            let count = mine().count();
            if count == 0 {
                return None;
            }
            let level = |level: Level| {
                mine()
                    .filter(|(i, _)| found[*i].iter().map(|f| f.level).max() == Some(level))
                    .count()
            };
            Some(json!({
                "author": author,
                "items": count,
                "bytes": mine().map(|(_, item)| item.text.len()).sum::<usize>(),
                "tokens": mine().map(|(i, _)| tokens[i]).sum::<u64>(),
                "review": level(Level::Review),
                "danger": level(Level::Danger),
            }))
        })
        .collect();
    let part = |answer: bool| -> u64 {
        account
            .items
            .iter()
            .zip(&tokens)
            .filter(|(item, _)| item.answer == answer)
            .map(|(_, tokens)| tokens)
            .sum()
    };
    let (request_tokens, answer_tokens) = (part(false), part(true));
    let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .map_or(PAGE, |limit| (limit as usize).clamp(1, PAGE));
    let end = (offset + limit).min(account.items.len());
    let items: Vec<Value> = (offset.min(end)..end)
        .map(|id| {
            let item = &account.items[id];
            let readable = full || open_to_apps(item.author);
            header(id, item, tokens[id], &found[id], readable)
        })
        .collect();
    json!({
        "sessionId": params["sessionId"],
        "agent": account.agent,
        "version": account.version,
        "evidence": account.evidence,
        "why": account.why,
        "requests": account.requests,
        "request": account.request,
        "at": account.at,
        "model": account.model,
        "tokens": {
            "input": account.input_tokens.unwrap_or(request_tokens),
            "counted": account.input_tokens.is_some(),
            "answer": answer_tokens,
        },
        "full": full,
        "authors": authors,
        "total": account.items.len(),
        "offset": offset,
        "items": items,
        "next": (end < account.items.len()).then_some(end),
    })
}

/// `_webacp/context/item {sessionId, request?, id}`: one item with its text
/// and where each finding is in it.
pub fn item(dir: &Path, params: &Value, full: bool) -> Result<Value, Refused> {
    let id = params
        .get("id")
        .and_then(Value::as_u64)
        .ok_or_else(|| Refused::Invalid("`id` is required".into()))? as usize;
    read(&account_of(dir, params)?, id, full)
}

/// Item `id` of an account, for a page that reads all (`full`) or not.
pub(super) fn read(account: &Account, id: usize, full: bool) -> Result<Value, Refused> {
    let item = account.items.get(id).ok_or_else(|| {
        Refused::Invalid(format!(
            "This context has items 0 to {}",
            account.items.len().saturating_sub(1)
        ))
    })?;
    if !(full || open_to_apps(item.author)) {
        return Err(Refused::Denied(
            "Only a page that may manage this computer reads what the agent and this computer's own files put into the context"
                .into(),
        ));
    }
    let found = scan::scan(item.author, &item.text);
    let tokens = tokens(account);
    let mut answer = header(id, item, tokens[id], &found, true);
    // Cut by characters, at most `TEXT` of them; the places are in UTF-16
    // units, so a finding past the cut is left out.
    let mut units = 0;
    let mut cut = item.text.len();
    for (count, (at, c)) in item.text.char_indices().enumerate() {
        if count == TEXT {
            cut = at;
            break;
        }
        units += c.len_utf16();
    }
    answer["text"] = json!(&item.text[..cut]);
    answer["truncated"] = json!(cut < item.text.len());
    answer["findings"] = json!(
        found
            .iter()
            .filter(|finding| finding.end <= units)
            .collect::<Vec<_>>()
    );
    answer["request"] = json!(account.request);
    Ok(answer)
}
