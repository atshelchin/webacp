//! Scheduled tasks (`docs/PROTOCOL.md` §3.14, `docs/DESIGN.md` §19): an app
//! registers a prompt and when to run it; the device runs it on time by
//! starting an agent in the app's folder, whether or not a page is
//! connected, records the run as a conversation of the app, and tells how
//! it went: `_webacp/tasks/changed` to the app's pages that are connected,
//! a Web Push (`crate::pages::push`) to its browsers that are not.
//!
//! - **Kept** per app in `.webacp/tasks.json`, the device's own corner of
//!   the app folder: written whole or not at all, never through a link, and
//!   read with the same checks a page's request gets (an agent can edit the
//!   file; it still cannot schedule what a page could not).
//! - **When**: [`due`] works out, from the computer's local time now, what
//!   is due, what was missed (run once if less than a day old) and what
//!   comes next. One run at a time on this device, in due order; a run
//!   takes a place among the running agents and waits for one if there is
//!   none.
//! - **Whose**: only apps this device lets in now run
//!   ([`super::trusted`]); a revoked app's tasks stay in its folder and do
//!   nothing.
//! - **The run** has no page to ask: the device answers its permission
//!   requests itself ([`permitted`]). The agent may read inside the app's
//!   folder and change files there except hidden ones; everything else is
//!   refused and listed for the person (`last.refused`). That holds for
//!   what the agent asks. For what it would do unasked (the person's own
//!   allow rules, commands it takes for harmless), an agent that has a way
//!   is started contained (`AgentSpec::unattended_meta`); `last.contained`
//!   says whether this run's was.

use std::collections::HashSet;
use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::memory::{Driver, Rule};
use super::record;
use crate::agents::AgentSpec;
use crate::agents::run::AgentRun;
use crate::config::Config;
use crate::device::home::now_ms;
use crate::pages::channel::{AGENT_UNAVAILABLE, INVALID_PARAMS, METHOD_NOT_FOUND, POLICY_DENIED};

/// `[tasks]` in config.toml.
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct TasksConfig {
    /// `false`: apps cannot schedule tasks, and none runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

const FILE: &str = ".webacp/tasks.json";
/// Tasks one app may have.
const MAX_TASKS: usize = 16;
/// The shortest and longest `interval`, in minutes (a quarter, a week).
const MIN_INTERVAL: u32 = 15;
const MAX_INTERVAL: u32 = 7 * 24 * 60;
const MAX_TITLE: usize = 80;
const MAX_PROMPT: usize = 8000;
const MAX_FILE_BYTES: u64 = 1_000_000;
/// One run takes at most this long.
const RUN_LIMIT: Duration = Duration::from_secs(15 * 60);
/// A `daily` or `once` time missed by more than this is not made up for.
const MISSED_MS: u64 = 24 * 3600 * 1000;
/// How often the schedule is looked at.
const TICK: Duration = Duration::from_secs(15);
/// With every agent place taken, a run asks again after this; and this
/// often a run looks whether its app is still let in.
const PLACE_RETRY: Duration = Duration::from_secs(10);
/// Refusals kept for the person, and how long a line may be.
pub(super) const MAX_REFUSED: usize = 8;
const MAX_LINE: usize = 200;
/// A count that starts further ahead than this is taken for a clock that
/// was set back.
const AHEAD_MS: u64 = 60_000;
const DAY_MS: i64 = 24 * 3600 * 1000;

pub const CHANGED: &str = "_webacp/tasks/changed";

type Refusal = (i64, String);

/// The app a request or a run is for.
#[derive(Debug, Clone, PartialEq)]
pub struct App {
    /// Its folder's name (`super::dir_name`).
    pub name: String,
    pub origin: Option<String>,
    /// The origin, or the name a program paired with.
    pub label: String,
}

// --- when ---

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Schedule {
    /// At `time` (`HH:MM`, this computer's local time) on `days` (0 is
    /// Sunday; none: every day).
    Daily {
        time: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        days: Vec<u8>,
    },
    /// `minutes` after the previous run ended (after it was made, for the
    /// first).
    Interval { minutes: u32 },
    /// Once, at `at` (Unix ms).
    Once { at: u64 },
}

/// The computer's local time, as the schedule needs it (tests give their
/// own, with a change to summer time where they want one).
pub trait Zone: Send + Sync {
    /// Seconds east of UTC in force at instant `at` (Unix ms).
    fn offset_at(&self, at: i64) -> i32;
}

/// The time zone this computer is set to.
struct Local;

impl Zone for Local {
    fn offset_at(&self, at: i64) -> i32 {
        use chrono::{Offset as _, TimeZone as _};
        match chrono::Local.timestamp_millis_opt(at) {
            chrono::LocalResult::Single(time) => time.offset().fix().local_minus_utc(),
            _ => 0,
        }
    }
}

/// `HH:MM` as minutes into the day.
fn minutes_of(time: &str) -> Option<u32> {
    let (h, m) = time.split_once(':')?;
    let two = |part: &str| {
        (part.len() == 2 && part.bytes().all(|b| b.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
    };
    let (h, m) = (two(h)?, two(m)?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

/// The local day (days since 1970-01-01) that instant `at` falls on.
fn local_day(zone: &dyn Zone, at: i64) -> i64 {
    (at + i64::from(zone.offset_at(at)) * 1000).div_euclid(DAY_MS)
}

/// 0 for Sunday … 6 for Saturday (1970-01-01 was a Thursday).
fn weekday(day: i64) -> u8 {
    (day + 4).rem_euclid(7) as u8
}

/// The instant at which the clock on the wall shows `minutes` past midnight
/// on local day `day`. Where the clock shows that time twice (it was set
/// back), the first; where it never does (it was set forward over it), the
/// first moment after.
fn wall_time(zone: &dyn Zone, day: i64, minutes: u32) -> i64 {
    let naive = day * DAY_MS + i64::from(minutes) * 60_000;
    // The offsets in force a day before and a day after: any change of the
    // clock near this time lies between them.
    let earlier = i64::from(zone.offset_at(naive - DAY_MS)) * 1000;
    let later = i64::from(zone.offset_at(naive + DAY_MS)) * 1000;
    let holds = |at: i64, offset: i64| i64::from(zone.offset_at(at)) * 1000 == offset;
    let (a, b) = (naive - earlier, naive - later);
    match (holds(a, earlier), holds(b, later)) {
        (true, true) => a.min(b),
        (true, false) => a,
        (false, true) => b,
        (false, false) => {
            // The time does not exist that day: the moment the clock jumped.
            let (mut before, mut after) = (a.min(b), a.max(b));
            let new = zone.offset_at(after);
            while after - before > 1 {
                let middle = before + (after - before) / 2;
                if zone.offset_at(middle) == new {
                    after = middle;
                } else {
                    before = middle;
                }
            }
            after
        }
    }
}

fn on_day(days: &[u8], day: i64) -> bool {
    days.is_empty() || days.contains(&weekday(day))
}

/// The first time after `after` the clock shows `minutes` on one of `days`.
fn next_daily(zone: &dyn Zone, after: i64, minutes: u32, days: &[u8]) -> Option<i64> {
    let today = local_day(zone, after);
    (today - 1..=today + 8)
        .filter(|day| on_day(days, *day))
        .map(|day| wall_time(zone, day, minutes))
        .find(|at| *at > after)
}

/// The last time up to `now` the clock showed `minutes` on one of `days`.
fn latest_daily(zone: &dyn Zone, now: i64, minutes: u32, days: &[u8]) -> Option<i64> {
    let today = local_day(zone, now);
    (today - 8..=today + 1)
        .rev()
        .filter(|day| on_day(days, *day))
        .map(|day| wall_time(zone, day, minutes))
        .find(|at| *at <= now)
}

/// What a schedule asks for at `now`, counted from `since` (when the task
/// was made or changed, or its last scheduled run).
#[derive(Debug, PartialEq)]
enum Due {
    /// Run now: it was due at this time.
    Run(u64),
    /// Its time passed more than [`MISSED_MS`] ago (the computer was off):
    /// not made up for.
    Skip,
    Wait(u64),
    /// A `once` that has had its time.
    Never,
}

fn due(schedule: &Schedule, since: u64, now: u64, zone: &dyn Zone) -> Due {
    // A clock that was set back does not hold a task up.
    let since = since.min(now);
    match schedule {
        Schedule::Daily { time, days } => {
            let Some(minutes) = minutes_of(time) else {
                return Due::Never;
            };
            // However many were missed, the last one counts, once.
            match latest_daily(zone, now as i64, minutes, days) {
                Some(at) if at as u64 > since && now - at as u64 >= MISSED_MS => Due::Skip,
                Some(at) if at as u64 > since => Due::Run(at as u64),
                _ => match next_daily(zone, now as i64, minutes, days) {
                    Some(at) => Due::Wait(at as u64),
                    None => Due::Never,
                },
            }
        }
        Schedule::Interval { minutes } => {
            let at = since + u64::from(*minutes) * 60_000;
            if now >= at {
                Due::Run(at)
            } else {
                Due::Wait(at)
            }
        }
        Schedule::Once { at } if since >= *at => Due::Never,
        Schedule::Once { at } if now < *at => Due::Wait(*at),
        Schedule::Once { at } if now - *at >= MISSED_MS => Due::Skip,
        Schedule::Once { at } => Due::Run(*at),
    }
}

/// When the task runs next, for pages: a time already here when it is due
/// now.
fn next(schedule: &Schedule, since: u64, now: u64, zone: &dyn Zone) -> Option<u64> {
    match due(schedule, since, now, zone) {
        Due::Run(at) | Due::Wait(at) => Some(at),
        // Skipped: what comes after.
        Due::Skip => match due(schedule, now, now, zone) {
            Due::Wait(at) => Some(at),
            _ => None,
        },
        Due::Never => None,
    }
}

// --- what is kept ---

/// A task as `.webacp/tasks.json` keeps it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Task {
    id: String,
    title: String,
    prompt: String,
    schedule: Schedule,
    enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agent: Option<String>,
    created: u64,
    /// From when the schedule counts: when the task was made, its schedule
    /// changed or it was switched on again, then its last scheduled run.
    since: u64,
    #[serde(default)]
    last: Option<Last>,
}

/// How a task's last run went.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Last {
    at: u64,
    ended: u64,
    /// `done`, `needs_you` (something was refused) or `failed`.
    status: String,
    session_id: Option<String>,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    refused: Vec<String>,
    #[serde(default)]
    seen: bool,
    /// The agent was started contained for the run (it has a way:
    /// `AgentSpec::unattended_meta`). Otherwise its own rules applied to
    /// what it did not ask the device for.
    #[serde(default)]
    contained: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct Kept {
    #[serde(default)]
    tasks: Vec<Value>,
}

impl Task {
    /// The task as pages get it.
    fn view(&self, cfg: &Config, dir: &Path, now: u64) -> Value {
        let next = (self.enabled && cfg.tasks.enabled)
            .then(|| next(&self.schedule, self.since, now, cfg.tasks.zone.as_ref()))
            .flatten();
        let mut view = json!({
            "id": self.id,
            "title": self.title,
            "prompt": self.prompt,
            "schedule": self.schedule,
            "enabled": self.enabled,
            "created": self.created,
            "next": next,
            "running": cfg.tasks.running_now(dir, &self.id),
            "last": self.last,
        });
        if let Some(agent) = &self.agent {
            view["agent"] = json!(agent);
        }
        view
    }
}

fn valid_id(id: &str) -> bool {
    let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    (1..=63).contains(&id.len())
        && plain(id.as_bytes()[0])
        && id.bytes().all(|b| plain(b) || b == b'-')
}

/// What a task may be, whoever wrote it: a page (`_webacp/tasks/put`) or
/// the file. `Err` names the field.
fn check(task: &Task) -> Result<(), String> {
    if !valid_id(&task.id) {
        return Err("`id`: 1–63 of a–z, 0–9 and `-`, not starting with `-`".into());
    }
    let title = task.title.chars().count();
    if !(1..=MAX_TITLE).contains(&title)
        || task.title.trim().is_empty()
        || task.title.chars().any(char::is_control)
    {
        return Err(format!("`title`: one line of 1–{MAX_TITLE} characters"));
    }
    let prompt = task.prompt.chars().count();
    if !(1..=MAX_PROMPT).contains(&prompt) || task.prompt.trim().is_empty() {
        return Err(format!("`prompt`: 1–{MAX_PROMPT} characters"));
    }
    match &task.schedule {
        Schedule::Daily { time, days } => {
            if minutes_of(time).is_none() {
                return Err("`schedule.time`: HH:MM, 00:00 to 23:59".into());
            }
            if days.len() > 7 || days.iter().any(|day| *day > 6) {
                return Err("`schedule.days`: days of the week, 0 (Sunday) to 6".into());
            }
        }
        Schedule::Interval { minutes } => {
            if !(MIN_INTERVAL..=MAX_INTERVAL).contains(minutes) {
                return Err(format!(
                    "`schedule.minutes`: {MIN_INTERVAL} to {MAX_INTERVAL}"
                ));
            }
        }
        Schedule::Once { .. } => {}
    }
    if let Some(agent) = &task.agent {
        let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.');
        if !(1..=64).contains(&agent.len()) || !agent.bytes().all(plain) {
            return Err("`agent`: an agent's id".into());
        }
    }
    Ok(())
}

/// A page's `{id, title, prompt, schedule, enabled?, agent?}`, checked. Its
/// times (`created`, `since`) are set when it is put.
fn definition(params: &Value) -> Result<Task, String> {
    let text = |name: &str| {
        params[name]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| format!("`{name}` is required (a string)"))
    };
    let schedule = &params["schedule"];
    let whole = |value: &Value, name: &str| {
        value
            .as_u64()
            .ok_or_else(|| format!("`schedule.{name}` is required (a whole number)"))
    };
    let schedule = match schedule["kind"].as_str() {
        Some("daily") => {
            let mut days = match &schedule["days"] {
                Value::Null => Vec::new(),
                Value::Array(days) => days
                    .iter()
                    .map(|day| day.as_u64().filter(|day| *day <= 6).map(|day| day as u8))
                    .collect::<Option<Vec<u8>>>()
                    .ok_or("`schedule.days`: days of the week, 0 (Sunday) to 6")?,
                _ => return Err("`schedule.days`: a list of days, 0 (Sunday) to 6".into()),
            };
            days.sort_unstable();
            days.dedup();
            Schedule::Daily {
                time: schedule["time"]
                    .as_str()
                    .ok_or("`schedule.time` is required: HH:MM")?
                    .to_string(),
                days,
            }
        }
        Some("interval") => Schedule::Interval {
            minutes: u32::try_from(whole(&schedule["minutes"], "minutes")?)
                .map_err(|_| format!("`schedule.minutes`: {MIN_INTERVAL} to {MAX_INTERVAL}"))?,
        },
        Some("once") => Schedule::Once {
            at: whole(&schedule["at"], "at")?,
        },
        _ => return Err("`schedule.kind`: \"daily\", \"interval\" or \"once\"".into()),
    };
    let enabled = match &params["enabled"] {
        Value::Null => true,
        Value::Bool(enabled) => *enabled,
        _ => return Err("`enabled`: true or false".into()),
    };
    let agent = match &params["agent"] {
        Value::Null => None,
        Value::String(agent) => Some(agent.clone()),
        _ => return Err("`agent`: an agent's id".into()),
    };
    let task = Task {
        id: text("id")?,
        title: text("title")?,
        prompt: text("prompt")?,
        schedule,
        enabled,
        agent,
        created: 0,
        since: 0,
        last: None,
    };
    check(&task)?;
    Ok(task)
}

/// Put `wanted` among `tasks` at `now`: a new task, or the new definition
/// of the one with its id, which keeps `created` and `last`.
fn place(tasks: &mut Vec<Task>, wanted: &Task, now: u64) -> Result<Task, Refusal> {
    let passed = |at: &u64| *at <= now;
    let late = || {
        (
            INVALID_PARAMS,
            "`schedule.at` must be in the future".to_string(),
        )
    };
    match tasks.iter_mut().find(|task| task.id == wanted.id) {
        Some(task) => {
            let same = task.schedule == wanted.schedule;
            // The same `once` again (a new title, say) stays as it was, run or not.
            if let Schedule::Once { at } = &wanted.schedule
                && passed(at)
                && !same
            {
                return Err(late());
            }
            // The schedule counts on from where it was, unless it changed or
            // the task was switched on again (what it missed while off is
            // not made up for).
            let since = if same && (task.enabled || !wanted.enabled) {
                task.since
            } else {
                now
            };
            *task = Task {
                created: task.created,
                since,
                last: task.last.take(),
                ..wanted.clone()
            };
            Ok(task.clone())
        }
        None => {
            if tasks.len() >= MAX_TASKS {
                return Err((
                    POLICY_DENIED,
                    format!("An app has at most {MAX_TASKS} tasks: remove one first"),
                ));
            }
            if matches!(&wanted.schedule, Schedule::Once { at } if passed(at)) {
                return Err(late());
            }
            let task = Task {
                created: now,
                since: now,
                ..wanted.clone()
            };
            tasks.push(task.clone());
            Ok(task)
        }
    }
}

/// Writers of the tasks files in this process.
static WRITING: Mutex<()> = Mutex::new(());

/// The tasks kept in the app folder `dir` (resolved), oldest first. A file
/// that is missing, not a plain file, too large or not what it should be
/// holds no tasks; an entry a page could not have put is left out.
fn load(dir: &Path) -> Vec<Task> {
    read(dir).unwrap_or_default()
}

/// As [`load`]; `None` when there is a file that is not tasks (not a plain
/// file, too large, not what it should be).
fn read(dir: &Path) -> Option<Vec<Task>> {
    let path = dir.join(FILE);
    if !std::fs::symlink_metadata(dir.join(".webacp")).is_ok_and(|meta| meta.is_dir()) {
        return None;
    }
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_FILE_BYTES => {}
        Ok(_) => return None,
        Err(_) => return Some(Vec::new()),
    }
    let kept: Kept = match std::fs::read_to_string(&path)
        .map_err(|e| e.to_string())
        .and_then(|text| serde_json::from_str(&text).map_err(|e| e.to_string()))
    {
        Ok(kept) => kept,
        Err(error) => {
            // Quietly: the file is read again every few seconds.
            tracing::debug!(file = %path.display(), "unreadable, taken as no tasks: {error}");
            return None;
        }
    };
    let mut tasks: Vec<Task> = Vec::new();
    for entry in kept.tasks {
        match serde_json::from_value::<Task>(entry) {
            Ok(mut task)
                if check(&task).is_ok()
                    && tasks.len() < MAX_TASKS
                    && !tasks.iter().any(|t| t.id == task.id) =>
            {
                if let Some(last) = &mut task.last {
                    last.refused.truncate(MAX_REFUSED);
                    last.refused = last.refused.iter().map(|line| one_line(line)).collect();
                    last.summary = one_line(&last.summary);
                }
                tasks.push(task);
            }
            _ => tracing::debug!(file = %path.display(), "left out a task that is not valid"),
        }
    }
    tasks.sort_by_key(|task| task.created);
    Some(tasks)
}

/// Write the tasks of `dir`, whole or not at all, and never through a link:
/// beside the file under a new name, then moved into its place.
fn save(dir: &Path, tasks: &[Task]) -> std::io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let own = dir.join(".webacp");
    if !std::fs::symlink_metadata(&own)?.is_dir() {
        return Err(std::io::Error::other(".webacp is not a folder"));
    }
    let target = dir.join(FILE);
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if !meta.is_file() => {
            return Err(std::io::Error::other("tasks.json is not a plain file"));
        }
        _ => {}
    }
    let part = own.join(format!(
        ".tasks.json.{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let text = serde_json::to_string_pretty(&json!({ "tasks": tasks }))?;
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .and_then(|()| std::fs::rename(&part, &target));
    if written.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    written
}

/// Move a tasks file that is there but could not be read out of the way
/// (`.webacp/tasks.json.unreadable`). Only a plain file in a real `.webacp`:
/// nothing is moved through a link.
fn set_aside(dir: &Path) {
    let plain = |path: &Path, folder: bool| {
        std::fs::symlink_metadata(path).is_ok_and(|meta| {
            if folder {
                meta.is_dir()
            } else {
                meta.is_file()
            }
        })
    };
    let (own, target) = (dir.join(".webacp"), dir.join(FILE));
    if plain(&own, true)
        && plain(&target, false)
        && let Err(error) = std::fs::rename(&target, own.join("tasks.json.unreadable"))
    {
        tracing::warn!(file = %target.display(), "an unreadable tasks file is replaced: {error}");
    }
}

/// Change the tasks of `dir`; written only if `change` says `Ok`.
fn change<R>(
    dir: &Path,
    change: impl FnOnce(&mut Vec<Task>) -> Result<R, Refusal>,
) -> Result<R, Refusal> {
    let _guard = WRITING.lock().unwrap();
    let kept = read(dir);
    let mut tasks = kept.clone().unwrap_or_default();
    let before = tasks.clone();
    let result = change(&mut tasks)?;
    if tasks != before {
        // A file that could not be read is not written over: it is kept
        // beside the new one, for whoever wants to look.
        if kept.is_none() {
            set_aside(dir);
        }
        save(dir, &tasks).map_err(|e| {
            (
                POLICY_DENIED,
                format!("Could not keep the app's tasks: {e}"),
            )
        })?;
    }
    Ok(result)
}

// --- the device's side ---

/// A run that is waiting its turn.
struct Job {
    app: App,
    dir: PathBuf,
    id: String,
    /// When it was due (asked for, if `manual`).
    due: u64,
    /// Asked for by a page (`_webacp/tasks/run`): the schedule stays as it is.
    manual: bool,
}

struct Active {
    dir: PathBuf,
    id: String,
    /// Rung when the task is removed.
    cancel: Arc<tokio::sync::Notify>,
}

#[derive(Default)]
struct State {
    queue: Vec<Job>,
    active: Option<Active>,
}

/// The device's scheduled tasks: what waits and what runs.
pub struct Tasks {
    /// `[tasks] enabled`.
    pub enabled: bool,
    zone: Box<dyn Zone>,
    /// How often a run looks again: for an agent place while none is free,
    /// and whether its app is still let in ([`PLACE_RETRY`]; tests do not
    /// wait that long).
    again: Duration,
    state: Mutex<State>,
    wake: tokio::sync::Notify,
}

impl Tasks {
    pub fn new(config: &TasksConfig) -> Tasks {
        Tasks::with_zone(config, Box::new(Local))
    }

    fn with_zone(config: &TasksConfig, zone: Box<dyn Zone>) -> Tasks {
        Tasks {
            enabled: config.enabled != Some(false),
            zone,
            again: PLACE_RETRY,
            state: Mutex::new(State::default()),
            wake: tokio::sync::Notify::new(),
        }
    }

    /// The app folder a task runs in now.
    pub fn running(&self) -> Option<PathBuf> {
        let state = self.state.lock().unwrap();
        state.active.as_ref().map(|active| active.dir.clone())
    }

    fn running_now(&self, dir: &Path, id: &str) -> bool {
        let state = self.state.lock().unwrap();
        state
            .active
            .as_ref()
            .is_some_and(|active| active.dir == dir && active.id == id)
    }

    /// Queue a run unless the task waits or runs already.
    fn queue(&self, job: Job) -> bool {
        let mut state = self.state.lock().unwrap();
        let same = |dir: &Path, id: &str| dir == job.dir && id == job.id;
        if state.queue.iter().any(|j| same(&j.dir, &j.id))
            || state.active.as_ref().is_some_and(|a| same(&a.dir, &a.id))
        {
            return false;
        }
        state.queue.push(job);
        // In due order; a stable sort keeps the order asked in.
        state.queue.sort_by_key(|job| job.due);
        true
    }

    /// The task is gone: it no longer waits, and its run is cancelled.
    fn forget(&self, dir: &Path, id: &str) {
        let mut state = self.state.lock().unwrap();
        state.queue.retain(|job| !(job.dir == dir && job.id == id));
        if let Some(active) = &state.active
            && active.dir == dir
            && active.id == id
        {
            active.cancel.notify_one();
        }
    }
}

/// The tasks kept in the app folder `dir`, for `webacp apps`: their ids
/// (plain letters by the rule for ids), with those switched off marked.
pub fn scheduled(dir: &Path) -> Vec<String> {
    load(dir)
        .into_iter()
        .map(|task| {
            if task.enabled {
                task.id
            } else {
                format!("{} (off)", task.id)
            }
        })
        .collect()
}

/// This computer's offset from UTC now, in minutes east.
fn utc_offset(zone: &dyn Zone, now: u64) -> i32 {
    zone.offset_at(now as i64) / 60
}

/// The app's folder, if it has one (resolved).
fn folder(cfg: &Config, app: &App) -> Option<PathBuf> {
    cfg.apps_dir
        .join(&app.name)
        .canonicalize()
        .ok()
        .filter(|dir| dir.join(".webacp").is_dir())
}

fn tell(cfg: &Config, app: &App, dir: &Path, task: &Task) {
    let view = task.view(cfg, dir, now_ms());
    cfg.pages
        .notify(&app.name, CHANGED, &json!({ "id": task.id, "task": view }));
}

/// `_webacp/tasks*` from a page of `app`: only ever that app's tasks.
pub fn handle(
    cfg: &Arc<Config>,
    app: &App,
    method: &str,
    params: &Value,
) -> Result<Value, Refusal> {
    let off = || {
        (
            POLICY_DENIED,
            "Scheduled tasks are turned off on this computer (`[tasks] enabled = false` in its config.toml)".to_string(),
        )
    };
    let id_of = |params: &Value| {
        params["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or((INVALID_PARAMS, "`id` is required (a string)".to_string()))
    };
    let now = now_ms();
    match method {
        "_webacp/tasks" => {
            let tasks: Vec<Value> = folder(cfg, app)
                .map(|dir| {
                    load(&dir)
                        .iter()
                        .map(|task| task.view(cfg, &dir, now))
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "tasks": tasks,
                "limits": { "tasks": MAX_TASKS, "minInterval": MIN_INTERVAL },
                "now": now,
                "utcOffset": utc_offset(cfg.tasks.zone.as_ref(), now),
            }))
        }
        "_webacp/tasks/put" => {
            if !cfg.tasks.enabled {
                return Err(off());
            }
            let wanted = definition(params).map_err(|e| (INVALID_PARAMS, e))?;
            // Everything is checked before anything is written, the folder included.
            let mut as_is = folder(cfg, app).map(|dir| load(&dir)).unwrap_or_default();
            place(&mut as_is, &wanted, now)?;
            let (dir, _) =
                super::ensure(&cfg.apps_dir, &app.name, app.origin.as_deref(), &app.label)
                    .map_err(|e| {
                        (
                            POLICY_DENIED,
                            format!("Could not make the app's folder: {e}"),
                        )
                    })?;
            let task = change(&dir, |tasks| place(tasks, &wanted, now))?;
            tell(cfg, app, &dir, &task);
            cfg.tasks.wake.notify_one();
            Ok(json!({ "task": task.view(cfg, &dir, now) }))
        }
        "_webacp/tasks/remove" => {
            let id = id_of(params)?;
            let Some(dir) = folder(cfg, app) else {
                return Ok(json!({ "removed": false }));
            };
            let removed = change(&dir, |tasks| {
                let before = tasks.len();
                tasks.retain(|task| task.id != id);
                Ok(tasks.len() != before)
            })?;
            if removed {
                cfg.tasks.forget(&dir, &id);
                cfg.pages
                    .notify(&app.name, CHANGED, &json!({ "id": id, "removed": true }));
            }
            Ok(json!({ "removed": removed }))
        }
        "_webacp/tasks/run" => {
            if !cfg.tasks.enabled {
                return Err(off());
            }
            let id = id_of(params)?;
            let dir = folder(cfg, app)
                .filter(|dir| load(dir).iter().any(|task| task.id == id))
                .ok_or((INVALID_PARAMS, format!("This app has no task {id:?}")))?;
            let job = Job {
                app: app.clone(),
                dir,
                id,
                due: now,
                manual: true,
            };
            if !cfg.tasks.queue(job) {
                return Err((
                    AGENT_UNAVAILABLE,
                    "This task is running (or waiting to run) already".into(),
                ));
            }
            cfg.tasks.wake.notify_one();
            Ok(json!({ "started": true }))
        }
        "_webacp/tasks/seen" => {
            let ids: Option<Vec<String>> = match &params["ids"] {
                Value::Null => None,
                Value::Array(ids) => Some(
                    ids.iter()
                        .map(|id| id.as_str().map(str::to_owned))
                        .collect::<Option<_>>()
                        .ok_or((INVALID_PARAMS, "`ids`: a list of task ids".to_string()))?,
                ),
                _ => return Err((INVALID_PARAMS, "`ids`: a list of task ids".into())),
            };
            if let Some(dir) = folder(cfg, app) {
                change(&dir, |tasks| {
                    for task in tasks.iter_mut() {
                        if ids.as_ref().is_none_or(|ids| ids.contains(&task.id))
                            && let Some(last) = &mut task.last
                        {
                            last.seen = true;
                        }
                    }
                    Ok(())
                })?;
            }
            Ok(json!({}))
        }
        _ => Err((METHOD_NOT_FOUND, format!("Unknown webacp method {method}"))),
    }
}

/// Start the scheduler: it looks at every app's tasks each [`TICK`] (and
/// when a page changes one), and runs what is due, one at a time.
pub fn spawn(cfg: Arc<Config>) {
    if !cfg.tasks.enabled {
        return;
    }
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = cfg.tasks.wake.notified() => {}
            }
            scan(&cfg, now_ms());
            start_next(&cfg);
        }
    });
}

/// Queue what is due at `now` among the tasks of the apps this device lets
/// in; a time missed too long ago is passed over.
fn scan(cfg: &Config, now: u64) {
    if !cfg.tasks.enabled {
        return;
    }
    let trusted = match super::trusted(&cfg.home) {
        Ok(trusted) => trusted,
        Err(error) => {
            tracing::warn!("no scheduled task runs: {error:#}");
            return;
        }
    };
    let mut seen = HashSet::new();
    for one in trusted {
        if !seen.insert(one.app.clone()) {
            continue;
        }
        let app = App {
            name: one.app,
            origin: one.origin,
            label: one.label,
        };
        let Some(dir) = folder(cfg, &app) else {
            continue;
        };
        // Skipped: its time was missed too long ago. Also counted from now:
        // a task whose count starts in the future (the clock was set back),
        // or it would wait until the clock gets there again.
        let mut skipped = Vec::new();
        for task in load(&dir).into_iter().filter(|task| task.enabled) {
            if task.since > now + AHEAD_MS {
                skipped.push(task.id);
                continue;
            }
            match due(&task.schedule, task.since, now, cfg.tasks.zone.as_ref()) {
                Due::Run(at) => {
                    cfg.tasks.queue(Job {
                        app: app.clone(),
                        dir: dir.clone(),
                        id: task.id,
                        due: at,
                        manual: false,
                    });
                }
                Due::Skip => skipped.push(task.id),
                Due::Wait(_) | Due::Never => {}
            }
        }
        if !skipped.is_empty() {
            tracing::info!(folder = %dir.display(), tasks = skipped.join(", "), "counting from now: a run missed more than a day ago, or the clock was set back");
            let passed = change(&dir, |tasks| {
                for task in tasks.iter_mut().filter(|task| skipped.contains(&task.id)) {
                    task.since = now;
                }
                Ok(())
            });
            if let Err((_, error)) = passed {
                tracing::warn!(folder = %dir.display(), "{error}");
            }
        }
    }
}

/// Start the first run that waits, if none is going on.
fn start_next(cfg: &Arc<Config>) {
    let (job, cancel) = {
        let mut state = cfg.tasks.state.lock().unwrap();
        if state.active.is_some() || state.queue.is_empty() {
            return;
        }
        let job = state.queue.remove(0);
        let cancel = Arc::new(tokio::sync::Notify::new());
        state.active = Some(Active {
            dir: job.dir.clone(),
            id: job.id.clone(),
            cancel: cancel.clone(),
        });
        (job, cancel)
    };
    /// The next run can start, however this one ended.
    struct Done(Arc<Config>);
    impl Drop for Done {
        fn drop(&mut self) {
            self.0.tasks.state.lock().unwrap().active = None;
            self.0.tasks.wake.notify_one();
        }
    }
    let cfg = cfg.clone();
    tokio::spawn(async move {
        let ended = {
            let _done = Done(cfg.clone());
            run(&cfg, &job, &cancel).await
        };
        // Over before the pages hear of it: `running` is false in what they get.
        if let Some((task, last)) = ended {
            tell(&cfg, &job.app, &job.dir, &task);
            announce(&cfg, &job.app, &task, &last);
        }
    });
}

/// One run of a task, from telling the pages it started to keeping how it
/// went: the task then and that, to tell.
async fn run(cfg: &Arc<Config>, job: &Job, cancel: &tokio::sync::Notify) -> Option<(Task, Last)> {
    let find = |tasks: Vec<Task>| tasks.into_iter().find(|task| task.id == job.id);
    let task = find(load(&job.dir))?;
    if !job.manual && !task.enabled {
        return None;
    }
    let at = now_ms();
    if !job.manual {
        // The schedule moves on now: a run the computer cut short (it went
        // off, webacp restarted) is not started again each time it comes back.
        let moved = change(&job.dir, |tasks| {
            if let Some(task) = tasks.iter_mut().find(|task| task.id == job.id) {
                task.since = at;
            }
            Ok(())
        });
        if let Err((_, error)) = moved {
            // It would be due again at once, for ever.
            tracing::warn!(folder = %job.dir.display(), task = job.id, "not run: {error}");
            return None;
        }
    }
    tracing::info!(folder = %job.dir.display(), task = job.id, manual = job.manual, "a scheduled task starts");
    if let Some(task) = find(load(&job.dir)) {
        tell(cfg, &job.app, &job.dir, &task);
    }
    let Some(outcome) = attempt(cfg, job, &task, cancel).await else {
        tracing::info!(folder = %job.dir.display(), task = job.id, "the run was stopped: its task was removed, or its app is no longer let in");
        return None;
    };
    let ended = now_ms();
    tracing::info!(folder = %job.dir.display(), task = job.id, status = outcome.status, "a scheduled task ended");
    let last = Last {
        at,
        ended,
        status: outcome.status.to_string(),
        session_id: outcome.session,
        summary: outcome.summary,
        refused: outcome.refused,
        seen: false,
        contained: outcome.contained,
    };
    let kept = change(&job.dir, |tasks| {
        Ok(tasks.iter_mut().find(|task| task.id == job.id).map(|task| {
            task.last = Some(last.clone());
            if !job.manual && matches!(task.schedule, Schedule::Interval { .. }) {
                task.since = ended;
            }
            task.clone()
        }))
    });
    match kept {
        Ok(task) => task.map(|task| (task, last)),
        // Not kept, but the pages still hear that it is over.
        Err((_, error)) => {
            tracing::warn!(folder = %job.dir.display(), task = job.id, "{error}");
            let task = Task {
                last: Some(last.clone()),
                ..task
            };
            Some((task, last))
        }
    }
}

/// How a run went.
struct Outcome {
    status: &'static str,
    summary: String,
    session: Option<String>,
    refused: Vec<String>,
    contained: bool,
}

impl Outcome {
    fn failed(why: &str) -> Outcome {
        Outcome {
            status: "failed",
            summary: one_line(why),
            session: None,
            refused: Vec::new(),
            contained: false,
        }
    }
}

/// Whether webacp can have this agent ask before it acts with nobody
/// there: it has a mode that asks (set and checked for the run,
/// `Driver::must_ask`), or is made to ask by its environment; or the
/// computer's owner added it (`[[agents]]`), and answers for how it is set
/// up. Of the other agents webacp does not know: they would run a task
/// unasked.
fn asks(spec: &AgentSpec) -> bool {
    spec.ask_mode.is_some() || !spec.env.is_empty() || spec.custom
}

/// The agent a task runs with: the one it names; else the one the person
/// last used in this app, Claude Code, or whichever is installed. Only one
/// that [`asks`].
fn agent(cfg: &Config, dir: &Path, wanted: Option<&str>) -> Result<AgentSpec, String> {
    let ready = |id: &str| {
        cfg.agents
            .iter()
            .find(|spec| spec.id == id && spec.available(&cfg.env.path))
            .cloned()
    };
    match wanted {
        Some(id) => {
            let spec = ready(id)
                .ok_or_else(|| format!("The agent \"{id}\" is not installed on this computer."))?;
            if !asks(&spec) {
                return Err(format!(
                    "{} is not run for scheduled tasks: webacp cannot make it ask before it acts.",
                    spec.name
                ));
            }
            Ok(spec)
        }
        None => record::last_agent(&dir.join(".webacp/conversations"))
            .and_then(|id| ready(&id))
            .filter(asks)
            .or_else(|| ready("claude").filter(asks))
            .or_else(|| {
                cfg.agents
                    .iter()
                    .find(|spec| spec.available(&cfg.env.path) && asks(spec))
                    .cloned()
            })
            .ok_or_else(|| {
                "No agent that webacp can run for scheduled tasks is installed on this computer."
                    .to_string()
            }),
    }
}

/// Run `task` with an agent in the app's folder; `None` if it was stopped:
/// its task was removed, or its app is no longer let in.
async fn attempt(
    cfg: &Arc<Config>,
    job: &Job,
    task: &Task,
    cancel: &tokio::sync::Notify,
) -> Option<Outcome> {
    let dir = &job.dir;
    // An app that was revoked while its run waited gets no run.
    let let_in =
        || super::trusted(&cfg.home).is_ok_and(|all| all.iter().any(|one| one.app == job.app.name));
    if !let_in() {
        return None;
    }
    let spec = match agent(cfg, dir, task.agent.as_deref()) {
        Ok(spec) => spec,
        Err(why) => return Some(Outcome::failed(&why)),
    };
    crate::agents::managed::ready(cfg, &spec).await;
    // A place among the running agents: waited for, as the upkeep does.
    let full = || cfg.max_agents != 0 && cfg.running.count() >= cfg.max_agents;
    let run = loop {
        if !full() {
            if !let_in() {
                return None;
            }
            match AgentRun::start(cfg, spec.clone(), None, Vec::new(), Some(dir)) {
                Ok(run) => break run,
                // The last place went in between.
                Err(_) if full() => {}
                Err(error) => return Some(Outcome::failed(&error)),
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(cfg.tasks.again) => {}
            _ = cancel.notified() => return None,
        }
    };
    let rules = super::instructions(dir, job.app.origin.as_deref(), &job.app.label);
    let mut driver = Driver::new(
        run,
        Rule::Task {
            dir: dir.to_path_buf(),
        },
    );
    // Revoked while it runs: it stops, as when its task is removed.
    let revoked = async {
        loop {
            tokio::time::sleep(cfg.tasks.again).await;
            if !let_in() {
                break;
            }
        }
    };
    // Pages that watch the app's conversations hear of this one as of any
    // other (`_webacp/conversations/changed`).
    let changed = |session: &str, what: &'static str| {
        let _ = cfg.lot.changes.send(crate::agents::run::Change {
            app: job.app.name.clone(),
            session: session.to_string(),
            what,
        });
    };
    let turn = tokio::select! {
        turn = tokio::time::timeout(RUN_LIMIT, drive(&mut driver, dir, rules, task, &changed)) => Some(turn),
        _ = cancel.notified() => None,
        _ = revoked => None,
    };
    let session = driver.run.sessions.first().cloned();
    let contained = driver.contained;
    let summary = summary(driver.last_message());
    let refused = std::mem::take(&mut driver.refused);
    driver.run.shutdown().await;
    // However it ended, what there is of it is in the record now.
    if let Some(session) = &session {
        changed(session, "turn");
    }
    let (status, summary) = match turn? {
        Ok(Ok(stop)) if stop == "end_turn" && refused.is_empty() => ("done", summary),
        Ok(Ok(stop)) if stop == "end_turn" => ("needs_you", summary),
        Ok(Ok(stop)) => (
            "failed",
            one_line(&format!("The agent stopped before it was done ({stop}).")),
        ),
        Ok(Err(error)) => ("failed", one_line(&format!("The agent failed: {error}."))),
        Err(_) => (
            "failed",
            format!("Timed out after {} minutes.", RUN_LIMIT.as_secs() / 60),
        ),
    };
    Some(Outcome {
        status,
        summary,
        session,
        refused,
        contained,
    })
}

/// The turn itself: a session in the app's folder, recorded as a
/// conversation of the app under the task's title; how the turn stopped.
async fn drive(
    driver: &mut Driver,
    dir: &Path,
    rules: String,
    task: &Task,
    changed: &(dyn Fn(&str, &'static str) + Sync),
) -> Result<String, String> {
    driver.initialize("webacp-tasks").await?;
    let opened = driver.open(dir, Some(rules), true).await?;
    let session = opened["sessionId"]
        .as_str()
        .ok_or("no session id")?
        .to_string();
    driver.must_ask(&session, &opened).await?;
    record::mark(&dir.join(".webacp/conversations"), &session, |entry| {
        entry["task"] = json!(task.id);
        // Its title is the task's, until someone names it (`rename`).
        if entry["titleBy"].is_null() {
            entry["title"] = json!(task.title);
        }
    });
    let block = device_block(&task.title, driver.contained);
    let turn = driver.say(&session, &task.prompt, Some(block));
    changed(&session, "prompt");
    let ended = driver.heard(turn).await?;
    Ok(ended["stopReason"].as_str().unwrap_or_default().to_string())
}

/// What the device tells the agent in front of a task's prompt (after the
/// folder's rules), recorded with it as context, not as what the person
/// said (`Driver::say`). It says of the rest only what holds for
/// this agent: started `contained`, it lacks the means; otherwise the device
/// refuses what it is asked, and the agent is told to keep to that where it
/// would not ask.
fn device_block(title: &str, contained: bool) -> String {
    let title = title.replace(['<', '>'], "");
    let rest = if contained {
        "anything else (running commands, network access, files elsewhere) is not available or is refused in this run"
    } else {
        "anything else (running commands, network access, files elsewhere) is refused when you ask for it, and you must \
         not do it unasked either: nobody is watching this run"
    };
    format!(
        "<webacp-task>This is a scheduled run of the task \"{title}\" of this app. Nobody is at the page now: you cannot \
         ask questions, and page tools are not available. You may read files in this folder, and create or change files \
         in it except hidden ones (names that start with a dot); {rest}. If the task needs something you could not do, \
         do what you can and say plainly what you could not do and why. End with a short result for the person: its \
         first line (at most 100 characters) is shown as a notification.</webacp-task>"
    )
}

/// Tell the app's browsers that are not connected how the run went.
fn announce(cfg: &Arc<Config>, app: &App, task: &Task, last: &Last) {
    // Decided now: a page that is here has just been told on its channel.
    let connected = cfg.pages.browsers(&app.name);
    let mut message = crate::pages::push::message(cfg, "task", app.origin.as_deref());
    message["task"] = json!(task.id);
    message["title"] = json!(task.title);
    message["status"] = json!(last.status);
    message["sessionId"] = json!(last.session_id);
    let (summary, status) = (last.summary.clone(), last.status.clone());
    let (cfg, name, topic) = (
        cfg.clone(),
        app.name.clone(),
        crate::pages::push::topic(&format!("task:{}", task.id)),
    );
    tokio::spawn(async move {
        // Never to a browser that was revoked since it subscribed.
        if !crate::pages::push::forget_revoked(&cfg) {
            return;
        }
        let said = move |lang: &str| {
            let mut message = message.clone();
            message["body"] = json!(match summary.as_str() {
                "" => plain_result(&status, lang).to_string(),
                summary => summary.to_string(),
            });
            message
        };
        cfg.push
            .announce(&cfg.home, &name, &connected, Some(&topic), &said)
            .await;
    });
}

/// A notification's words when the agent left none.
fn plain_result(status: &str, lang: &str) -> &'static str {
    match (status, lang) {
        ("done", "zh") => "已完成。",
        ("needs_you", "zh") => "已结束，但有些步骤被拒绝了，需要你来处理。",
        (_, "zh") => "运行失败。",
        ("done", _) => "Done.",
        ("needs_you", _) => "It ended, but some steps were refused and need you.",
        _ => "The run failed.",
    }
}

/// One line of at most [`MAX_LINE`] characters.
fn one_line(text: &str) -> String {
    let line = text
        .split(|c: char| c.is_control())
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    match line.char_indices().nth(MAX_LINE - 1) {
        Some((at, _)) if line[at..].chars().count() > 1 => format!("{}…", &line[..at]),
        _ => line,
    }
}

/// The first line of the agent's last message that says something, without
/// Markdown's marks in front of it.
fn summary(message: &str) -> String {
    message
        .lines()
        .map(|line| {
            line.trim()
                .trim_start_matches(|c: char| {
                    matches!(c, '#' | '*' | '-' | '>') || c.is_whitespace()
                })
                .trim_end_matches(['*', '#'])
                .trim()
        })
        .find(|line| !line.is_empty())
        .map(one_line)
        .unwrap_or_default()
}

/// A refusal in words for the person: `what`, then what it was about.
pub(super) fn refusal(what: &str, about: &str) -> String {
    match one_line(about).as_str() {
        "" => one_line(what),
        about => one_line(&format!("{what}: {about}")),
    }
}

/// Whether a task run may do what it asks permission for (`call` is the
/// request's `toolCall`): read inside the app's folder `dir` (resolved), or
/// create, change and delete files in it that are not hidden (`.webacp/`
/// holds the tasks themselves and the app's setup). Everything else is
/// refused: commands, the network, moving files, other folders, a request
/// that does not say what it is or which files. `Err` is the refusal in
/// words for the person.
pub(super) fn permitted(call: &Value, dir: &Path) -> Result<(), String> {
    let title = call["title"].as_str().unwrap_or_default();
    let raw = &call["rawInput"];
    let words = |keys: &[&str]| {
        keys.iter().find_map(|key| match &raw[*key] {
            Value::String(text) => Some(text.clone()),
            Value::Array(parts) => Some(
                parts
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" "),
            ),
            _ => None,
        })
    };
    // A command or an address is refused whatever the call says it is.
    if let Some(command) = words(&["command", "cmd", "script"]) {
        return Err(refusal("run a command", &command));
    }
    if let Some(address) = words(&["url"]) {
        return Err(refusal("use the network", &address));
    }
    let changes = match call["kind"].as_str().unwrap_or_default() {
        "read" | "search" => false,
        "edit" | "delete" => true,
        // Claude Code's notebook tool says "other".
        "other" if raw["notebook_path"].is_string() => true,
        "execute" => return Err(refusal("run a command", title)),
        "fetch" => return Err(refusal("use the network", title)),
        // Where to is not something a request must say.
        "move" => return Err(refusal("move a file", title)),
        // Neither the request nor what the agent said of the call before.
        "" => return Err(refusal("use a tool that does not say what it does", title)),
        other => return Err(refusal(&format!("use a tool ({other})"), title)),
    };
    // Every place the call names, wherever it names it: its locations, the
    // files of its diffs (a rename's new name is only there), and what its
    // input calls a path.
    let named = |list: &'static str| {
        call[list]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry["path"].as_str())
    };
    let mut paths: Vec<&str> = named("locations").chain(named("content")).collect();
    for (key, value) in raw.as_object().into_iter().flatten() {
        if key.to_ascii_lowercase().ends_with("path")
            && let Some(path) = value.as_str()
        {
            paths.push(path);
        }
    }
    if paths.is_empty() {
        let what = if changes {
            "change files without saying which"
        } else {
            "read files without saying which"
        };
        return Err(refusal(what, title));
    }
    for path in paths {
        if let Err(why) = inside(dir, path, changes) {
            return Err(refusal(why, path));
        }
    }
    Ok(())
}

/// Whether `path` (absolute, or relative to `dir`) is a place in the app's
/// folder `dir` (resolved) a task run may read, or with `change` write:
/// after following links, and by no way that goes up (`..`).
fn inside(dir: &Path, path: &str, change: bool) -> Result<(), &'static str> {
    let outside = if change {
        "change a file outside the app's folder"
    } else {
        "read a file outside the app's folder"
    };
    // `~` is the home folder to some tools and a name to others.
    if path.is_empty() || path.contains('\0') || path.starts_with('~') {
        return Err(outside);
    }
    // No way that goes up, by the text itself and whichever separator: `dir`
    // is resolved, which on Windows makes it a verbatim path (`\\?\C:\…`),
    // and joined to one `/` is no separator, so `Path::components` would not
    // see the `..` in `data/../x`.
    if path.split(['/', '\\']).any(|part| part == "..") {
        return Err(outside);
    }
    // For the same reason the path is given Windows' own separator there.
    let text = if cfg!(windows) {
        path.replace('/', "\\")
    } else {
        path.to_string()
    };
    let given = Path::new(&text);
    let full = if given.is_absolute() {
        given.to_path_buf()
    } else {
        dir.join(given)
    };
    if full
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(outside);
    }
    let real = resolve(&full).ok_or(outside)?;
    let Ok(within) = real.strip_prefix(dir) else {
        return Err(outside);
    };
    if !change {
        return Ok(());
    }
    if within.as_os_str().is_empty() {
        return Err("change the app's folder itself");
    }
    let hidden = |path: &Path| {
        path.components()
            .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
    };
    // By where it leads, and by the name asked for (a link into `.webacp`,
    // or one named `.x`).
    if hidden(within) || full.strip_prefix(dir).is_ok_and(hidden) {
        return Err("change a hidden file");
    }
    Ok(())
}

/// `path` with its links followed, as far as it exists; what is not there
/// yet is taken as named. `None` when something on the way is there but
/// leads nowhere known (a link to nothing).
fn resolve(path: &Path) -> Option<PathBuf> {
    let mut there = path.to_path_buf();
    let mut rest = Vec::new();
    loop {
        match there.canonicalize() {
            Ok(real) => return Some(rest.iter().rev().fold(real, |path, name| path.join(name))),
            Err(_) if there.symlink_metadata().is_ok() => return None,
            Err(_) => {
                rest.push(there.file_name()?.to_owned());
                if !there.pop() {
                    return None;
                }
            }
        }
    }
}

// Many tests here start a fake agent as a child process and are Unix only; where they are left
// out (Windows), what only they use would be dead code to the lints.
#[cfg(test)]
#[cfg_attr(not(unix), allow(dead_code, unused_imports))]
mod tests;
