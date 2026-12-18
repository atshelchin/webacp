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

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::account::{self, Account, Author, Item};
use super::scan::{self, Level};
use super::sources::{self, Looked, Reviewed, Source, State};
use super::{claude, codex, ledger};

/// Who asks.
pub struct Asker<'a> {
    /// A page that may manage this computer, or the command on it: reads
    /// everything, and may mark sources as looked at.
    pub full: bool,
    /// The device's own folder (where what the person looked at is kept).
    pub home: &'a Path,
    /// The page's origin, or `cli`.
    pub by: &'a str,
}

/// A conversation's account, and what its sources are looked up with.
pub(super) struct Told {
    pub account: Account,
    /// The app's folder name.
    pub app: String,
    /// The folder the session worked in.
    pub cwd: Option<PathBuf>,
}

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
fn account_of(dir: &Path, params: &Value) -> Result<Told, Refused> {
    let told = |account: Account, entry: &Value| Told {
        account,
        app: dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
        cwd: entry["cwd"].as_str().map(PathBuf::from),
    };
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
                    return Ok(told(account, &entry));
                }
            }
        }
        "codex" => {
            if let Some(read) = codex::locate(session).and_then(|f| codex::Rollout::read(&f).ok())
                && !read.items.is_empty()
            {
                return Ok(told(account::of_codex(&read, &relayed), &entry));
            }
        }
        _ => {}
    }
    Ok(told(account::of_relayed(agent, &relayed), &entry))
}

/// The standing sources of an account, where each is on this computer, and
/// where each stands against what the person looked at.
fn standing(told: &Told, asker: &Asker) -> Vec<(Source, State, Option<Looked>)> {
    let mut found = sources::of(&told.account);
    if told.account.agent == "claude"
        && let Some(config) = claude::config_dir()
    {
        sources::locate_claude_skills(&mut found, told.cwd.as_deref(), &config);
    }
    let states = Reviewed::at(asker.home).states(&found, &told.account.agent, &told.app);
    found
        .into_iter()
        .zip(states)
        .map(|(source, (state, looked))| (source, state, looked))
        .collect()
}

/// How many sources there are in each state.
fn counts(standing: &[(Source, State, Option<Looked>)]) -> Value {
    let of = |state: State| standing.iter().filter(|(_, s, _)| *s == state).count();
    json!({
        "total": standing.len(),
        "reviewed": of(State::Reviewed),
        "changed": of(State::Changed),
        "new": of(State::New),
        "unreviewed": of(State::Unreviewed),
    })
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
pub fn summary(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    let told = account_of(dir, params)?;
    let mut answer = summarize(&told.account, params, asker.full);
    answer["sources"] = counts(&standing(&told, asker));
    Ok(answer)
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
pub fn item(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    let id = params
        .get("id")
        .and_then(Value::as_u64)
        .ok_or_else(|| Refused::Invalid("`id` is required".into()))? as usize;
    read(&account_of(dir, params)?.account, id, asker.full)
}

const NOT_FOR_APPS: &str = "Only a page that may manage this computer reads what the agent and this computer's own files put into the context";

/// A source as a page lists it.
fn source_header(source: &Source, state: State, looked: Option<&Looked>, full: bool) -> Value {
    let readable = full || open_to_apps(source.author);
    let found = scan::scan(source.author, &source.text);
    let mut rules: Vec<(&str, Level)> = Vec::new();
    for finding in &found {
        match rules.iter_mut().find(|(rule, _)| *rule == finding.rule) {
            Some((_, level)) => *level = (*level).max(finding.level),
            None => rules.push((finding.rule, finding.level)),
        }
    }
    json!({
        "key": source.key,
        "author": source.author,
        "kind": source.kind,
        "name": source.name,
        "detail": source.detail,
        // Where a file is on this computer is the person's to know.
        "path": if full { source.path.clone() } else { None },
        "bytes": source.text.len(),
        "fingerprint": source.fingerprint,
        "state": state,
        "lookedAt": looked.map(|looked| looked.at),
        "lookedBy": looked.map(|looked| looked.by.clone()),
        "items": source.items,
        "readable": readable,
        "start": if readable { start_of(&source.text) } else { String::new() },
        "findings": rules.iter().map(|(rule, level)| json!({ "rule": rule, "level": level })).collect::<Vec<_>>(),
    })
}

/// `_webacp/context/sources {sessionId, request?}`: the standing sources of
/// a conversation's context (each skill, instruction file, MCP server's
/// instructions and tools, hook, the app's own instructions and tools), and
/// where each stands against what the person looked at.
pub fn sources(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    let told = account_of(dir, params)?;
    let standing = standing(&told, asker);
    Ok(json!({
        "sessionId": params["sessionId"],
        "request": told.account.request,
        "counts": counts(&standing),
        "sources": standing
            .iter()
            .map(|(source, state, looked)| source_header(source, *state, looked.as_ref(), asker.full))
            .collect::<Vec<_>>(),
    }))
}

/// `_webacp/context/source {sessionId, request?, key}`: one source with its
/// text, where each finding is in it, and, when it changed, the text the
/// person looked at before (`was`).
pub fn source(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    let key = params
        .get("key")
        .and_then(Value::as_str)
        .ok_or_else(|| Refused::Invalid("`key` is required".into()))?;
    let told = account_of(dir, params)?;
    let standing = standing(&told, asker);
    let (source, state, looked) = standing
        .iter()
        .find(|(source, ..)| source.key == key)
        .ok_or_else(|| Refused::Invalid(format!("No source {key:?} in this context")))?;
    if !(asker.full || open_to_apps(source.author)) {
        return Err(Refused::Denied(NOT_FOR_APPS.into()));
    }
    let mut answer = source_header(source, *state, looked.as_ref(), true);
    if !asker.full {
        answer["path"] = Value::Null;
    }
    answer["text"] = json!(source.text);
    answer["findings"] = json!(scan::scan(source.author, &source.text));
    answer["request"] = json!(told.account.request);
    if *state == State::Changed {
        answer["was"] = json!(looked.as_ref().and_then(|looked| looked.text.clone()));
    }
    Ok(answer)
}

/// `_webacp/context/review {sessionId, request?, sources: [{key,
/// fingerprint}] | all: true, undo?}`: the person looked at these sources as
/// they are now (`undo`: take that back). Only for a page that may manage
/// this computer. A fingerprint that is no longer the source's is skipped:
/// what is marked is what was looked at.
pub fn review(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    if !asker.full {
        return Err(Refused::Denied(
            "Only a page that may manage this computer says what the person has looked at".into(),
        ));
    }
    let told = account_of(dir, params)?;
    let standing = standing(&told, asker);
    let undo = params.get("undo").and_then(Value::as_bool) == Some(true);
    let chosen: Vec<&Source> = if params.get("all").and_then(Value::as_bool) == Some(true) {
        standing
            .iter()
            .filter(|(_, state, _)| undo || *state != State::Reviewed)
            .map(|(source, ..)| source)
            .collect()
    } else {
        let asked = params
            .get("sources")
            .and_then(Value::as_array)
            .ok_or_else(|| Refused::Invalid("`sources` or `all` is required".into()))?;
        standing
            .iter()
            .map(|(source, ..)| source)
            .filter(|source| {
                asked.iter().any(|one| {
                    one["key"] == source.key.as_str()
                        && (undo || one["fingerprint"] == source.fingerprint.as_str())
                })
            })
            .collect()
    };
    let book = Reviewed::at(asker.home);
    let (agent, app) = (told.account.agent.as_str(), told.app.as_str());
    let done = if undo {
        book.unmark(&chosen, agent, app)
    } else {
        book.mark(&chosen, agent, app, asker.by)
    }
    .map_err(|error| Refused::Invalid(format!("Could not keep it: {error}")))?;
    // As it stands now.
    let standing = self::standing(&told, asker);
    Ok(
        json!({ "reviewed": if undo { 0 } else { done }, "forgotten": if undo { done } else { 0 }, "counts": counts(&standing) }),
    )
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
        return Err(Refused::Denied(NOT_FOR_APPS.into()));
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

/// The folder of the app `app` names, among the apps' folders in `apps`:
/// a folder's name as [`apps`] lists it, never a path.
pub fn app_dir(apps: &Path, app: &str) -> Option<PathBuf> {
    let plain = !app.is_empty()
        && !app.starts_with('.')
        && app
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    let dir = apps.join(app).canonicalize().ok()?;
    (plain && dir.parent() == apps.canonicalize().ok().as_deref() && dir.join(".webacp").is_dir())
        .then_some(dir)
}

/// `_webacp/context/apps`: the apps that hold conversations on this
/// computer, for a page that may manage it: `{apps: [{app, origin, label,
/// conversations, updated}]}`, the latest first.
pub fn apps(apps: &Path) -> Value {
    let mut found: Vec<Value> = std::fs::read_dir(apps)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let dir = app_dir(apps, &name)?;
            let read = |file: &str| -> Option<Value> {
                serde_json::from_slice(&std::fs::read(dir.join(".webacp").join(file)).ok()?).ok()
            };
            let index = read("conversations/index.json")?;
            let held = index.as_array()?;
            if held.is_empty() {
                return None;
            }
            let about = read("app.json").unwrap_or_default();
            Some(json!({
                "app": name,
                "origin": about["origin"],
                "label": about["name"],
                "conversations": held.len(),
                "updated": held.iter().filter_map(|c| c["updated"].as_u64()).max(),
            }))
        })
        .collect();
    found.sort_by_key(|app| std::cmp::Reverse(app["updated"].as_u64().unwrap_or(0)));
    json!({ "apps": found })
}
