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

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::account::{self, Account, Author, Item};
use super::scan::{self, Level};
use super::sources::{self, Looked, Reviewed, Source, State};
use super::{claude, codex, grok, ledger, pi, seams};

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
    /// Started without what is installed for the agent.
    pub bare: bool,
    /// The subagents the conversation started (Claude Code).
    pub started: Vec<claude::Subagent>,
    /// The subagent the account is of, where it is not the conversation's
    /// own; with the agent's session file of the conversation.
    pub subagent: Option<claude::Subagent>,
    /// The agent's session file of the conversation.
    pub file: Option<PathBuf>,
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
/// Characters of text one page of a listing with texts carries, about: the
/// item that passes it is the page's last.
const PAGE_TEXT: usize = 400_000;
/// Characters of a message a seam is placed by.
const SAID: usize = 200;
/// What a search takes: characters of the words looked for, items answered
/// with, places given in one item.
const QUERY: std::ops::RangeInclusive<usize> = 2..=200;
const HITS: usize = 200;
const PLACES: usize = 50;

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

/// Whether the page reads an item's text: all of them (`full`), or what its
/// author leaves open to an app's page, where the item passed through it.
fn reads(item: &Item, full: bool) -> bool {
    full || (open_to_apps(item.author) && !item.closed)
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
        bare: entry["bare"] == true,
        started: Vec::new(),
        subagent: None,
        file: None,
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
    // Which request of `count`: the one asked for, else the last.
    let index_in = |count: usize| match wanted {
        Some(number) if number >= 1 && number as usize <= count => Ok(number as usize - 1),
        Some(_) => Err(Refused::Invalid(format!(
            "This conversation has requests 1 to {count}"
        ))),
        None => Ok(count - 1),
    };
    let subagent = match params.get("subagent") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) if agent == "claude" => Some(id.as_str()),
        Some(Value::String(_)) => {
            return Err(Refused::Invalid(
                "Only Claude Code records what its subagents were given".into(),
            ));
        }
        Some(_) => return Err(Refused::Invalid("`subagent` is a subagent's id".into())),
    };
    match agent.as_str() {
        "claude" => {
            let file = claude::locate(session);
            let started = file.as_deref().map(claude::subagents).unwrap_or_default();
            if let Some(id) = subagent {
                let unknown =
                    || Refused::Invalid(format!("This conversation started no subagent {id:?}"));
                let file = file.ok_or_else(unknown)?;
                let one = started
                    .iter()
                    .find(|one| one.id == id)
                    .ok_or_else(unknown)?;
                let read = claude::read_kept(&one.file)
                    .ok()
                    .filter(|read| read.len() > 0)
                    .ok_or_else(|| {
                        Refused::Invalid("Claude Code recorded no request of this subagent".into())
                    })?;
                let task = task_of(&file, &started, one);
                let cwd = entry["cwd"].as_str().map(Path::new);
                let account =
                    subagent_account(&read, index_in(read.len())?, task.as_deref(), one, cwd)
                        .ok_or_else(unknown)?;
                let mut told = told(account, &entry);
                told.subagent = Some(one.clone());
                (told.started, told.file) = (started, Some(file));
                return Ok(told);
            }
            let read = file
                .as_deref()
                .and_then(|file| claude::read_kept(file).ok());
            if let Some(read) = read.filter(|read| read.len() > 0)
                && let Some(account) = account::of_claude(&read, index_in(read.len())?, &relayed)
            {
                let mut told = told(account, &entry);
                (told.started, told.file) = (started, file);
                return Ok(told);
            }
        }
        "codex" => {
            if let Some(read) = codex::locate(session).and_then(|f| codex::Rollout::read(&f).ok())
                && !read.items.is_empty()
            {
                return Ok(told(account::of_codex(&read, &relayed), &entry));
            }
        }
        "grok" => {
            if let Some(read) = grok::locate(session).and_then(|dir| grok::Record::read(&dir).ok())
                && !read.items.is_empty()
            {
                return Ok(told(account::of_grok(&read, &relayed), &entry));
            }
        }
        "pi" => {
            if let Some(read) = pi::locate(session).and_then(|file| pi::Record::read(&file).ok())
                && !read.items.is_empty()
            {
                return Ok(told(account::of_pi(&read, &relayed), &entry));
            }
        }
        _ => {}
    }
    Ok(told(account::of_relayed(agent, &relayed), &entry))
}

/// What the model wrote as the task of the subagent `one`: in the record of
/// who started it, the conversation itself or (for one a subagent started)
/// one of the subagents a step above.
fn task_of(file: &Path, started: &[claude::Subagent], one: &claude::Subagent) -> Option<String> {
    let above = started
        .iter()
        .filter(|other| one.depth > 1 && other.depth + 1 == one.depth)
        .map(|other| other.file.as_path());
    let files: Vec<&Path> = if one.depth > 1 {
        above.chain([file]).collect()
    } else {
        vec![file]
    };
    files
        .into_iter()
        .find_map(|file| claude::call_prompt(file, &one.call))
}

/// Request `index` of the subagent `one`, read from its session file, as an
/// account: its task by the call that started it, and, for a type that is
/// installed, the type's own words in its system prompt by where the type is
/// defined on this computer.
fn subagent_account(
    read: &claude::Session,
    index: usize,
    task: Option<&str>,
    one: &claude::Subagent,
    cwd: Option<&Path>,
) -> Option<Account> {
    type Found = Option<(String, &'static str, String)>;
    // Where a subagent's type is defined, by its file: folders are searched
    // for it once (a subagent's system prompt is the same all its life).
    static KEPT: std::sync::Mutex<Option<HashMap<PathBuf, Found>>> = std::sync::Mutex::new(None);
    const MOST: usize = 256;
    let mut account = account::of_claude_subagent(read, index, task)?;
    if one.builtin != Some(false) {
        return Some(account);
    }
    let kept = {
        let kept = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        kept.as_ref().and_then(|kept| kept.get(&one.file).cloned())
    };
    let found = kept.unwrap_or_else(|| {
        let fits = |body: &str| {
            account
                .items
                .iter()
                .any(|item| item.kind == "system_prompt" && item.text.contains(body))
        };
        let found = claude::config_dir()
            .and_then(|config| sources::locate_claude_agent(&one.kind, cwd, &config, &fits));
        let mut kept = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let kept = kept.get_or_insert_with(HashMap::new);
        if kept.len() >= MOST {
            kept.clear();
        }
        kept.insert(one.file.clone(), found.clone());
        found
    });
    let definition = found
        .as_ref()
        .map(|(path, scope, body)| (path.as_str(), *scope, body.as_str()));
    account::installed_type(&mut account, &one.kind, definition);
    Some(account)
}

/// What says which subagent this is: Claude Code's notes about it, and the
/// model's own name for the task.
fn subagent_about(one: &claude::Subagent) -> Value {
    json!({
        "id": one.id,
        "type": one.kind,
        "builtin": one.builtin,
        "description": one.description,
        "depth": one.depth,
        "finished": one.finished,
        "call": one.call,
    })
}

/// A subagent as the conversation's summary lists it: which it is, how much
/// it was given, and how many of its items are ones to look at. Kept while
/// neither its file nor what the person looked at changes: a subagent that
/// is done never changes, and a conversation may have started many.
pub(super) fn subagent_brief(told: &Told, one: &claude::Subagent, asker: &Asker) -> Value {
    type Stamp = (u64, Option<std::time::SystemTime>);
    type Key = (PathBuf, Stamp, Stamp, String);
    static KEPT: std::sync::Mutex<Option<HashMap<Key, Value>>> = std::sync::Mutex::new(None);
    /// Briefs kept at most; past it all are let go.
    const MOST: usize = 512;
    let stamp = |file: &Path| -> Stamp {
        std::fs::metadata(file).map_or((0, None), |about| (about.len(), about.modified().ok()))
    };
    let key: Key = (
        one.file.clone(),
        stamp(&one.file),
        stamp(&asker.home.join("context-reviewed.json")),
        told.app.clone(),
    );
    let kept = |key: &Key| {
        let kept = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        kept.as_ref().and_then(|kept| kept.get(key).cloned())
    };
    if let Some(brief) = kept(&key) {
        return brief;
    }
    let mut brief = subagent_about(one);
    let account = claude::Session::read(&one.file)
        .ok()
        .filter(|read| read.len() > 0)
        .and_then(|read| {
            let task = told
                .file
                .as_deref()
                .and_then(|file| task_of(file, &told.started, one));
            subagent_account(
                &read,
                read.len() - 1,
                task.as_deref(),
                one,
                told.cwd.as_deref(),
            )
        });
    if let Some(account) = account {
        let within = Told {
            account,
            app: told.app.clone(),
            cwd: told.cwd.clone(),
            bare: told.bare,
            started: Vec::new(),
            subagent: Some(one.clone()),
            file: None,
        };
        let looked = looked_at(&within.account, &standing(&within, asker, false));
        let account = &within.account;
        let loud = |level: Level| {
            account
                .items
                .iter()
                .enumerate()
                .filter(|(id, item)| loudest(&found_in(*id, item, &looked)) == Some(level))
                .count()
        };
        let rough: u64 = tokens(account)
            .iter()
            .zip(&account.items)
            .filter(|(_, item)| !item.answer)
            .map(|(tokens, _)| tokens)
            .sum();
        brief["requests"] = json!(account.requests);
        brief["at"] = json!(account.at);
        brief["model"] = json!(account.model);
        brief["evidence"] = json!(account.evidence);
        brief["why"] = json!(account.why);
        brief["items"] = json!(account.items.len());
        brief["tokens"] = json!(account.input_tokens.unwrap_or(rough));
        brief["review"] = json!(loud(Level::Review));
        brief["danger"] = json!(loud(Level::Danger));
    } else {
        // Nothing recorded of it (an older Claude Code, or it has not asked
        // the model anything yet).
        brief["requests"] = json!(0);
    }
    let mut kept = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let kept = kept.get_or_insert_with(HashMap::new);
    if kept.len() >= MOST {
        kept.clear();
    }
    kept.insert(key, brief.clone());
    brief
}

/// Says of each listed item that is a call that started a subagent, or the
/// report that came back from one (as the call's result, or handed over
/// apart from it), which subagent: what it read is in an account of its own.
pub(super) fn link_subagents(told: &Told, listed: &mut Value) {
    let Some(id) = listed["id"].as_u64() else {
        return;
    };
    let Some(item) = told.account.items.get(id as usize) else {
        return;
    };
    let of = |one: &&claude::Subagent| {
        (!item.call.is_empty() && one.call == item.call)
            || (!item.subagent.is_empty() && one.id == item.subagent)
    };
    if let Some(one) = told.started.iter().find(of) {
        listed["subagent"] = json!(one.id);
    }
}

/// A source with where it stands against what the person looked at.
pub(super) type Standing = (Source, State, Option<Looked>);

/// The standing sources of an account, and where each stands against what
/// the person looked at. `located`: with where each is on this computer
/// (folders are searched for it: only for an answer that says where).
fn standing(told: &Told, asker: &Asker, located: bool) -> Vec<Standing> {
    let mut found = sources::of(&told.account);
    if located
        && told.account.agent == "claude"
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

/// The places in an account's items that the person has looked at: where
/// each source that reads as it did when they looked at it is in an item's
/// text. By item, in UTF-16 units (what findings are placed in).
pub(super) type LookedAt = HashMap<usize, Vec<(usize, usize)>>;

pub(super) fn looked_at(account: &Account, standing: &[Standing]) -> LookedAt {
    let mut places = LookedAt::new();
    for (source, state, _) in standing {
        if *state != State::Reviewed {
            continue;
        }
        for (id, bytes) in &source.at {
            let text = &account.items[*id].text;
            // An earlier copy that read otherwise is not what they looked at.
            if text.get(bytes.clone()) != Some(source.text.as_str()) {
                continue;
            }
            let start = text[..bytes.start].encode_utf16().count();
            let end = start + source.text.encode_utf16().count();
            places.entry(*id).or_default().push((start, end));
        }
    }
    places
}

/// What the rules find in item `id`, each finding marked when it lies in a
/// place the person has looked at.
fn found_in(id: usize, item: &Item, looked: &LookedAt) -> Vec<scan::Finding> {
    let mut found = scan::scan(item.author, &item.text);
    if let Some(places) = looked.get(&id) {
        for finding in &mut found {
            finding.looked = places
                .iter()
                .any(|(start, end)| *start <= finding.start && finding.end <= *end);
        }
    }
    found
}

/// The worst of the findings the person has not looked at: what makes an
/// item one to look at.
fn loudest(found: &[scan::Finding]) -> Option<Level> {
    found
        .iter()
        .filter(|finding| !finding.looked)
        .map(|finding| finding.level)
        .max()
}

/// Each rule once: at its worst among the places the person has not looked
/// at, or, where they looked at every place of it, saying so.
fn rules_of(found: &[scan::Finding]) -> Vec<Value> {
    let mut rules: Vec<(&str, Level, bool)> = Vec::new();
    for finding in found {
        match rules.iter_mut().find(|(rule, ..)| *rule == finding.rule) {
            Some((_, level, looked)) if *looked == finding.looked => {
                *level = (*level).max(finding.level);
            }
            // The first place of it they have not looked at.
            Some((_, level, looked)) if *looked => {
                (*level, *looked) = (finding.level, false);
            }
            Some(_) => {}
            None => rules.push((finding.rule, finding.level, finding.looked)),
        }
    }
    rules
        .iter()
        .map(|(rule, level, looked)| {
            let mut one = json!({ "rule": rule, "level": level });
            if *looked {
                one["looked"] = json!(true);
            }
            one
        })
        .collect()
}

/// How many sources there are in each state.
fn counts(standing: &[Standing]) -> Value {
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
        "findings": rules_of(found),
    })
}

/// `_webacp/context {sessionId, request?, offset?, limit?}`: the account of
/// a conversation, its items listed without their text.
pub fn summary(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    let told = account_of(dir, params)?;
    let standing = standing(&told, asker, false);
    let looked = looked_at(&told.account, &standing);
    let mut answer = summarize(&told.account, params, asker.full, &looked);
    answer["sources"] = counts(&standing);
    answer["bare"] = json!(told.bare);
    for listed in answer["items"].as_array_mut().into_iter().flatten() {
        link_subagents(&told, listed);
    }
    match &told.subagent {
        Some(one) => answer["subagent"] = subagent_about(one),
        None if !told.started.is_empty() => {
            answer["subagents"] = told
                .started
                .iter()
                .map(|one| subagent_brief(&told, one, asker))
                .collect();
        }
        None => {}
    }
    Ok(answer)
}

/// An account as a page is told it: `full` for a page that reads all;
/// `looked`: the places in it the person has looked at.
pub(super) fn summarize(account: &Account, params: &Value, full: bool, looked: &LookedAt) -> Value {
    let tokens = tokens(account);
    let found: Vec<Vec<scan::Finding>> = account
        .items
        .iter()
        .enumerate()
        .map(|(id, item)| found_in(id, item, looked))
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
                    .filter(|(i, _)| loudest(&found[*i]) == Some(level))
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
    let mut end = (offset + limit).min(account.items.len());
    // `texts`: each item with its text and where its findings are, for a
    // page that keeps the whole account (an export). A page ends where it
    // has enough text.
    let texts = params.get("texts").and_then(Value::as_bool) == Some(true);
    let mut carried = 0;
    let mut items: Vec<Value> = Vec::new();
    for id in offset.min(end)..end {
        let item = &account.items[id];
        let readable = reads(item, full);
        let mut listed = header(id, item, tokens[id], &found[id], readable);
        if texts && readable {
            let (cut, units) = cut_at(&item.text, TEXT);
            listed["text"] = json!(&item.text[..cut]);
            listed["truncated"] = json!(cut < item.text.len());
            listed["places"] = json!(
                found[id]
                    .iter()
                    .filter(|finding| finding.end <= units)
                    .collect::<Vec<_>>()
            );
            carried += cut;
        }
        items.push(listed);
        if carried >= PAGE_TEXT {
            end = id + 1;
            break;
        }
    }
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
    let told = account_of(dir, params)?;
    let looked = looked_at(&told.account, &standing(&told, asker, false));
    let mut answer = read(&told.account, id, asker.full, &looked)?;
    link_subagents(&told, &mut answer);
    Ok(answer)
}

const NOT_FOR_APPS: &str = "Only a page that may manage this computer reads what the agent and this computer's own files put into the context";

/// A source as a page lists it.
fn source_header(source: &Source, state: State, looked: Option<&Looked>, full: bool) -> Value {
    let readable = full || open_to_apps(source.author);
    let found = found_of(source, state);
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
        "findings": rules_of(&found),
    })
}

/// What the rules find in a source: looked at, all of it, where the source
/// reads as it did when the person looked at it.
fn found_of(source: &Source, state: State) -> Vec<scan::Finding> {
    let mut found = scan::scan(source.author, &source.text);
    for finding in &mut found {
        finding.looked = state == State::Reviewed;
    }
    found
}

/// `_webacp/context/sources {sessionId, request?}`: the standing sources of
/// a conversation's context (each skill, instruction file, MCP server's
/// instructions and tools, hook, the app's own instructions and tools), and
/// where each stands against what the person looked at.
pub fn sources(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    let told = account_of(dir, params)?;
    let standing = standing(&told, asker, true);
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
    let standing = standing(&told, asker, true);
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
    answer["findings"] = json!(found_of(source, *state));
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
///
/// A finding in a source the person looked at is no longer a reason to look
/// ([`looked_at`]). So `all` leaves out the sources a rule found something
/// in (`left`: how many): those are marked one by one, by someone who was
/// shown the finding.
pub fn review(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    if !asker.full {
        return Err(Refused::Denied(
            "Only a page that may manage this computer says what the person has looked at".into(),
        ));
    }
    let told = account_of(dir, params)?;
    let standing = standing(&told, asker, false);
    let undo = params.get("undo").and_then(Value::as_bool) == Some(true);
    let mut left: Vec<&Source> = Vec::new();
    let chosen: Vec<&Source> = if params.get("all").and_then(Value::as_bool) == Some(true) {
        let (flagged, plain): (Vec<&Source>, Vec<&Source>) = standing
            .iter()
            .filter(|(_, state, _)| undo || *state != State::Reviewed)
            .map(|(source, ..)| source)
            .partition(|source| !undo && !scan::scan(source.author, &source.text).is_empty());
        left = flagged;
        plain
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
            .and_then(|done| book.leave(&left, agent, app).map(|()| done))
    }
    .map_err(|error| Refused::Invalid(format!("Could not keep it: {error}")))?;
    // As it stands now.
    let standing = self::standing(&told, asker, false);
    Ok(json!({
        "reviewed": if undo { 0 } else { done },
        "forgotten": if undo { done } else { 0 },
        "left": left.len(),
        "counts": counts(&standing),
    }))
}

/// Where `text` is cut to carry at most `most` characters of it: the byte
/// to cut at, and how many UTF-16 units come before it.
fn cut_at(text: &str, most: usize) -> (usize, usize) {
    let mut units = 0;
    for (count, (at, c)) in text.char_indices().enumerate() {
        if count == most {
            return (at, units);
        }
        units += c.len_utf16();
    }
    (text.len(), units)
}

/// Item `id` of an account, for a page that reads all (`full`) or not.
pub(super) fn read(
    account: &Account,
    id: usize,
    full: bool,
    looked: &LookedAt,
) -> Result<Value, Refused> {
    let item = account.items.get(id).ok_or_else(|| {
        Refused::Invalid(format!(
            "This context has items 0 to {}",
            account.items.len().saturating_sub(1)
        ))
    })?;
    if !reads(item, full) {
        return Err(Refused::Denied(NOT_FOR_APPS.into()));
    }
    let found = found_in(id, item, looked);
    let tokens = tokens(account);
    let mut answer = header(id, item, tokens[id], &found, true);
    // The places are in UTF-16 units, so a finding past the cut is left out.
    let (cut, units) = cut_at(&item.text, TEXT);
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

/// `_webacp/context/seams {sessionId}`: where in the conversation the model
/// was given something the chat does not show, and how much of what
/// ([`seams`]). For a chat to say so at that place; the items themselves are
/// read with `_webacp/context`.
pub fn seams(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    if params.get("subagent").is_some_and(|id| !id.is_null()) {
        return Err(Refused::Invalid(
            "Seams are places in the chat: a subagent has none".into(),
        ));
    }
    let told = account_of(dir, params)?;
    let standing = standing(&told, asker, false);
    let mut answer = seams_of(&told.account, &looked_at(&told.account, &standing));
    answer["sessionId"] = params["sessionId"].clone();
    answer["sources"] = counts(&standing);
    // What a subagent read is not in this conversation's context at all:
    // a chat says so at the call that started it (`call`).
    if !told.started.is_empty() {
        answer["subagents"] = told
            .started
            .iter()
            .map(|one| subagent_brief(&told, one, asker))
            .collect();
    }
    Ok(answer)
}

/// The seams of an account as a page is told them. An item is flagged for
/// a finding the person has not looked at (`looked`: the places they have).
pub(super) fn seams_of(account: &Account, looked: &LookedAt) -> Value {
    let tokens = tokens(account);
    let listed: Vec<Value> = seams::of(account)
        .iter()
        .map(|seam| {
            // By author and kind, in the order they first come.
            let mut parts: Vec<(Author, &str, usize, u64)> = Vec::new();
            let mut flagged = 0;
            let mut worst: Option<Level> = None;
            let mut first_flagged: Option<usize> = None;
            for id in &seam.items {
                let item = &account.items[*id];
                match parts
                    .iter_mut()
                    .find(|(author, kind, ..)| *author == item.author && *kind == item.kind)
                {
                    Some((_, _, items, sum)) => {
                        *items += 1;
                        *sum += tokens[*id];
                    }
                    None => parts.push((item.author, item.kind, 1, tokens[*id])),
                }
                if let Some(level) = loudest(&found_in(*id, item, looked)) {
                    flagged += 1;
                    worst = worst.max(Some(level));
                    first_flagged.get_or_insert(*id);
                }
            }
            let (cut, _) = cut_at(&seam.said, SAID);
            json!({
                "turn": seam.turn,
                "said": &seam.said[..cut],
                "cut": cut < seam.said.len(),
                "ids": seam.items,
                "tokens": seam.items.iter().map(|id| tokens[*id]).sum::<u64>(),
                "bytes": seam.items.iter().map(|id| account.items[*id].text.len()).sum::<usize>(),
                "parts": parts
                    .iter()
                    .map(|(author, kind, items, tokens)| {
                        json!({ "author": author, "kind": kind, "items": items, "tokens": tokens })
                    })
                    .collect::<Vec<_>>(),
                "flagged": flagged,
                "worst": worst,
                "firstFlagged": first_flagged,
            })
        })
        .collect();
    // The person's messages still in the context: a page counts its own
    // from the end by these, and checks the first by how it starts.
    let said = seams::said(account);
    let first = said.first().map(|id| {
        let text = &account.items[*id].text;
        let (cut, _) = cut_at(text, SAID);
        json!({ "said": &text[..cut], "cut": cut < text.len() })
    });
    json!({
        "request": account.request,
        "evidence": account.evidence,
        "counted": account.input_tokens.is_some(),
        "messages": said.len(),
        "first": first,
        "seams": listed,
    })
}

/// A character as a search compares it: without its case.
fn folded(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

/// Where `query` (already [`folded`]) is in `text`, whatever the case: how
/// often, the first `most` places in UTF-16 units, and the first place in
/// characters.
fn places_of(text: &str, query: &str, most: usize) -> (usize, Vec<(usize, usize)>, usize) {
    // Folding keeps the number of characters, so the two walk together.
    let plain: String = text.chars().map(folded).collect();
    let mut walk = plain.char_indices().zip(text.chars()).peekable();
    let (mut units, mut chars) = (0, 0);
    let mut until = |byte: usize, units: &mut usize, chars: &mut usize| {
        while let Some(((_, _), c)) = walk.next_if(|((at, _), _)| *at < byte) {
            *units += c.len_utf16();
            *chars += 1;
        }
    };
    let (mut count, mut places, mut first) = (0, Vec::new(), 0);
    for (at, found) in plain.match_indices(query) {
        if places.len() < most {
            until(at, &mut units, &mut chars);
            let start = units;
            if count == 0 {
                first = chars;
            }
            until(at + found.len(), &mut units, &mut chars);
            places.push((start, units));
        }
        count += 1;
    }
    (count, places, first)
}

/// `_webacp/context/search {sessionId, request?, query}`: the items whose
/// text has `query` in it, whatever the case, with where. A page that does
/// not read everything is answered from what it may read; `unread` says how
/// many items that left out.
pub fn search(dir: &Path, params: &Value, asker: &Asker) -> Result<Value, Refused> {
    let query: String = params
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .chars()
        .map(folded)
        .collect();
    let length = query.chars().count();
    if !QUERY.contains(&length) {
        return Err(Refused::Invalid(format!(
            "`query` takes {} to {} characters",
            QUERY.start(),
            QUERY.end()
        )));
    }
    let told = account_of(dir, params)?;
    let looked = looked_at(&told.account, &standing(&told, asker, false));
    Ok(search_in(&told.account, &query, asker.full, &looked))
}

/// The answer of a search for `query` (already [`folded`]) in an account.
pub(super) fn search_in(account: &Account, query: &str, full: bool, looked: &LookedAt) -> Value {
    const BEFORE: usize = 48;
    const AFTER: usize = 120;
    let length = query.chars().count();
    let tokens = tokens(account);
    let (mut hits, mut items, mut matches, mut unread) = (Vec::new(), 0, 0, 0);
    for (id, item) in account.items.iter().enumerate() {
        if item.sealed {
            continue;
        }
        if !reads(item, full) {
            unread += 1;
            continue;
        }
        let (count, places, first) = places_of(&item.text, query, PLACES);
        if count == 0 {
            continue;
        }
        items += 1;
        matches += count;
        if hits.len() >= HITS {
            continue;
        }
        // The first place with what is around it, on one line.
        let from = first.saturating_sub(BEFORE);
        let around: Vec<char> = item
            .text
            .chars()
            .skip(from)
            .take(first - from + length + AFTER)
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect();
        let units = |chars: &[char]| chars.iter().map(|c| c.len_utf16()).sum::<usize>();
        let start = units(&around[..first - from]);
        let end = start + units(&around[first - from..(first - from + length).min(around.len())]);
        let found = found_in(id, item, looked);
        let mut hit = header(id, item, tokens[id], &found, true);
        hit["count"] = json!(count);
        hit["places"] = json!(places);
        hit["around"] = json!({
            "text": around.iter().collect::<String>(),
            "start": start,
            "end": end,
            "before": from > 0,
            "after": item.text.chars().nth(from + around.len()).is_some(),
        });
        hits.push(hit);
    }
    json!({
        "request": account.request,
        "hits": hits,
        "items": items,
        "matches": matches,
        "unread": unread,
    })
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
