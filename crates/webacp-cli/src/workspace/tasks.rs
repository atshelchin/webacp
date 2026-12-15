//! Scheduled tasks (`docs/PROTOCOL.md` §3.14, `docs/DESIGN.md` §19): an app
//! registers a prompt and when to run it; the device runs it on time by
//! starting an agent in the app's folder, whether or not a page is
//! connected, records the run as a conversation of the app, and tells how
//! it went: `_webacp/tasks/changed` to the app's pages that are connected,
//! a Web Push (`crate::push`) to its browsers that are not.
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
use crate::Config;
use crate::agents::AgentSpec;
use crate::channel::{AGENT_UNAVAILABLE, INVALID_PARAMS, METHOD_NOT_FOUND, POLICY_DENIED};
use crate::home::now_ms;
use crate::run::AgentRun;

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
    crate::managed::ready(cfg, &spec).await;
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
        let _ = cfg.lot.changes.send(crate::run::Change {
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
    let mut message = crate::push::message(cfg, "task", app.origin.as_deref());
    message["task"] = json!(task.id);
    message["title"] = json!(task.title);
    message["status"] = json!(last.status);
    message["sessionId"] = json!(last.session_id);
    let (summary, status) = (last.summary.clone(), last.status.clone());
    let (cfg, name, topic) = (
        cfg.clone(),
        app.name.clone(),
        crate::push::topic(&format!("task:{}", task.id)),
    );
    tokio::spawn(async move {
        // Never to a browser that was revoked since it subscribed.
        if !crate::push::forget_revoked(&cfg) {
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
mod tests {
    use super::*;
    use crate::home::{Home, Pairing};
    use crate::push::fake::Browser;

    // --- when ---

    const HOUR: i64 = 3_600_000;

    /// A zone whose clock changes at the given instants: `(from, seconds
    /// east)`, in order; before the first, the first one's offset.
    struct Changing(Vec<(i64, i32)>);

    impl Zone for Changing {
        fn offset_at(&self, at: i64) -> i32 {
            self.0
                .iter()
                .rev()
                .find(|(from, _)| at >= *from)
                .unwrap_or(&self.0[0])
                .1
        }
    }

    fn fixed(hours: i32) -> Changing {
        Changing(vec![(i64::MIN, hours * 3600)])
    }

    /// Days since 1970-01-01 of a date (Howard Hinnant's algorithm).
    fn day(y: i64, m: i64, d: i64) -> i64 {
        let y = if m <= 2 { y - 1 } else { y };
        let era = y.div_euclid(400);
        let yoe = y.rem_euclid(400);
        let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        era * 146_097 + doe - 719_468
    }

    /// The instant of a UTC date and time.
    fn utc(y: i64, m: i64, d: i64, h: i64, min: i64) -> i64 {
        day(y, m, d) * DAY_MS + h * HOUR + min * 60_000
    }

    /// New York in 2027: summer time from 14 March 02:00 (07:00 UTC) to
    /// 7 November 02:00 (06:00 UTC).
    fn new_york() -> Changing {
        Changing(vec![
            (i64::MIN, -5 * 3600),
            (utc(2027, 3, 14, 7, 0), -4 * 3600),
            (utc(2027, 11, 7, 6, 0), -5 * 3600),
        ])
    }

    fn daily(time: &str, days: &[u8]) -> Schedule {
        Schedule::Daily {
            time: time.into(),
            days: days.to_vec(),
        }
    }

    #[test]
    fn times_of_day() {
        assert_eq!(minutes_of("08:00"), Some(480));
        assert_eq!(minutes_of("00:00"), Some(0));
        assert_eq!(minutes_of("23:59"), Some(1439));
        for bad in [
            "24:00", "8:00", "08:60", "0800", "08:00:00", "ab:cd", "", "+8:00", "08:0",
        ] {
            assert_eq!(minutes_of(bad), None, "{bad}");
        }
        assert_eq!(day(1970, 1, 1), 0);
        assert_eq!(weekday(day(1970, 1, 1)), 4, "a Thursday");
        assert_eq!(weekday(day(2026, 12, 15)), 2, "a Tuesday");
        assert_eq!(weekday(day(2027, 3, 14)), 0, "a Sunday");
    }

    #[test]
    fn daily_runs_at_the_local_time_on_its_days() {
        let zone = fixed(8); // UTC+8, no summer time
        // Tuesday 15 December 2026, 07:00 local.
        let now = utc(2026, 12, 14, 23, 0);
        let at = |d: i64, h: i64, m: i64| utc(2026, 12, d, h, m) - 8 * HOUR;
        assert_eq!(next_daily(&zone, now, 480, &[]), Some(at(15, 8, 0)));
        assert_eq!(
            next_daily(&zone, at(15, 8, 0), 480, &[]),
            Some(at(16, 8, 0)),
            "strictly after"
        );
        assert_eq!(
            next_daily(&zone, at(15, 8, 0) - 1, 480, &[]),
            Some(at(15, 8, 0))
        );
        // Weekdays only: from Friday evening to Monday.
        let weekdays = [1, 2, 3, 4, 5];
        assert_eq!(
            next_daily(&zone, at(18, 20, 0), 480, &weekdays),
            Some(at(21, 8, 0))
        );
        assert_eq!(
            next_daily(&zone, at(20, 7, 0), 480, &[0]),
            Some(at(20, 8, 0)),
            "a Sunday"
        );
        assert_eq!(
            next_daily(&zone, at(20, 9, 0), 480, &[0]),
            Some(at(27, 8, 0))
        );
        assert_eq!(
            latest_daily(&zone, at(21, 7, 0), 480, &weekdays),
            Some(at(18, 8, 0))
        );
        assert_eq!(
            latest_daily(&zone, at(21, 8, 0), 480, &weekdays),
            Some(at(21, 8, 0))
        );
        // West of UTC the local day is not the UTC day.
        let west = fixed(-10);
        let local = |d: i64, h: i64| utc(2026, 12, d, h, 0) + 10 * HOUR;
        assert_eq!(
            next_daily(&west, local(15, 22), 23 * 60, &[2]),
            Some(local(15, 23))
        );
        assert_eq!(
            next_daily(&west, local(15, 23), 23 * 60, &[2]),
            Some(local(22, 23))
        );
    }

    #[test]
    fn daily_keeps_the_wall_time_when_the_clock_changes() {
        let zone = new_york();
        // 08:00 the day before the clock goes forward is 13:00 UTC, the day
        // it does and after 12:00 UTC: still 08:00 on the wall.
        let before = utc(2027, 3, 13, 13, 0);
        assert_eq!(next_daily(&zone, before - 1, 480, &[]), Some(before));
        assert_eq!(
            next_daily(&zone, before, 480, &[]),
            Some(utc(2027, 3, 14, 12, 0))
        );
        assert_eq!(
            next_daily(&zone, utc(2027, 3, 14, 12, 0), 480, &[]),
            Some(utc(2027, 3, 15, 12, 0))
        );
        // 02:30 does not exist on 14 March: the first moment after, 03:00
        // summer time, which is 07:00 UTC. The days around it are untouched.
        let gap = 150;
        assert_eq!(
            wall_time(&zone, day(2027, 3, 13), gap),
            utc(2027, 3, 13, 7, 30)
        );
        assert_eq!(
            wall_time(&zone, day(2027, 3, 14), gap),
            utc(2027, 3, 14, 7, 0)
        );
        assert_eq!(
            wall_time(&zone, day(2027, 3, 15), gap),
            utc(2027, 3, 15, 6, 30)
        );
        assert_eq!(
            next_daily(&zone, utc(2027, 3, 13, 7, 30), gap, &[]),
            Some(utc(2027, 3, 14, 7, 0))
        );
        assert_eq!(
            next_daily(&zone, utc(2027, 3, 14, 7, 0), gap, &[]),
            Some(utc(2027, 3, 15, 6, 30)),
            "once that day, not again an hour later"
        );
        // The edges of the gap: 01:59 exists (06:59 UTC), 03:00 too (07:00 UTC).
        assert_eq!(
            wall_time(&zone, day(2027, 3, 14), 119),
            utc(2027, 3, 14, 6, 59)
        );
        assert_eq!(
            wall_time(&zone, day(2027, 3, 14), 180),
            utc(2027, 3, 14, 7, 0)
        );

        // 01:30 comes twice on 7 November: the first (summer time, 05:30
        // UTC), and only that one.
        let twice = 90;
        assert_eq!(
            wall_time(&zone, day(2027, 11, 7), twice),
            utc(2027, 11, 7, 5, 30)
        );
        assert_eq!(
            next_daily(&zone, utc(2027, 11, 7, 5, 30), twice, &[]),
            Some(utc(2027, 11, 8, 6, 30)),
            "not the second 01:30 an hour later"
        );
        // 08:00 across the change back: 12:00 UTC before, 13:00 UTC after.
        assert_eq!(
            next_daily(&zone, utc(2027, 11, 6, 12, 0), 480, &[]),
            Some(utc(2027, 11, 7, 13, 0))
        );
        // The weekday is the local one: Sunday 7 November 00:30 is still
        // Saturday's date in UTC-less terms nowhere; it is 04:30 UTC Sunday.
        assert_eq!(
            next_daily(&zone, utc(2027, 11, 6, 12, 0), 30, &[0]),
            Some(utc(2027, 11, 7, 4, 30))
        );
        // A zone whose clock goes forward at midnight (00:00 does not exist).
        let midnight = Changing(vec![
            (i64::MIN, -3 * 3600),
            (utc(2027, 9, 5, 3, 0), -2 * 3600),
        ]);
        assert_eq!(
            wall_time(&midnight, day(2027, 9, 5), 0),
            utc(2027, 9, 5, 3, 0)
        );
        // East of UTC, the other half of the year (Sydney: forward on
        // 3 October 2027 at 02:00, which is 2 October 16:00 UTC).
        let sydney = Changing(vec![
            (i64::MIN, 10 * 3600),
            (utc(2027, 10, 2, 16, 0), 11 * 3600),
        ]);
        assert_eq!(
            wall_time(&sydney, day(2027, 10, 3), 150),
            utc(2027, 10, 2, 16, 0)
        );
        assert_eq!(
            wall_time(&sydney, day(2027, 10, 3), 480),
            utc(2027, 10, 2, 21, 0)
        );
        assert_eq!(
            wall_time(&sydney, day(2027, 10, 2), 480),
            utc(2027, 10, 1, 22, 0)
        );
    }

    #[test]
    fn what_is_due_and_what_was_missed() {
        let zone = fixed(0);
        let t = |d: i64, h: i64, m: i64| utc(2026, 12, d, h, m) as u64;
        let eight = daily("08:00", &[]);
        // Made at 07:00: waits for 08:00, runs then, and (counted from that
        // run) waits for the next day.
        assert_eq!(
            due(&eight, t(15, 7, 0), t(15, 7, 30), &zone),
            Due::Wait(t(15, 8, 0))
        );
        assert_eq!(
            due(&eight, t(15, 7, 0), t(15, 8, 0), &zone),
            Due::Run(t(15, 8, 0))
        );
        assert_eq!(
            due(&eight, t(15, 8, 0), t(15, 8, 1), &zone),
            Due::Wait(t(16, 8, 0))
        );
        // The computer slept through 08:00 and woke at 20:00: run once.
        assert_eq!(
            due(&eight, t(15, 7, 0), t(15, 20, 0), &zone),
            Due::Run(t(15, 8, 0))
        );
        // Off for five days: one run, for the last 08:00, not five.
        assert_eq!(
            due(&eight, t(10, 7, 0), t(15, 9, 0), &zone),
            Due::Run(t(15, 8, 0))
        );
        assert_eq!(
            due(&eight, t(15, 9, 0), t(15, 9, 1), &zone),
            Due::Wait(t(16, 8, 0))
        );
        // Mondays only, off on Monday the 14th: a day later it is too late.
        let mondays = daily("08:00", &[1]);
        assert_eq!(
            due(&mondays, t(10, 0, 0), t(15, 7, 59), &zone),
            Due::Run(t(14, 8, 0))
        );
        assert_eq!(due(&mondays, t(10, 0, 0), t(15, 8, 0), &zone), Due::Skip);
        assert_eq!(
            next(&mondays, t(10, 0, 0), t(15, 8, 0), &zone),
            Some(t(21, 8, 0))
        );
        assert_eq!(
            due(&mondays, t(15, 8, 0), t(15, 8, 0), &zone),
            Due::Wait(t(21, 8, 0))
        );
        assert_eq!(
            next(&eight, t(15, 7, 0), t(15, 20, 0), &zone),
            Some(t(15, 8, 0)),
            "due now"
        );

        // Once: waits, runs, is over; missed by a day or more, it is not made up for.
        let once = Schedule::Once { at: t(15, 12, 0) };
        assert_eq!(
            due(&once, t(15, 7, 0), t(15, 11, 59), &zone),
            Due::Wait(t(15, 12, 0))
        );
        assert_eq!(
            due(&once, t(15, 7, 0), t(15, 12, 0), &zone),
            Due::Run(t(15, 12, 0))
        );
        assert_eq!(
            due(&once, t(15, 7, 0), t(16, 11, 59), &zone),
            Due::Run(t(15, 12, 0))
        );
        assert_eq!(due(&once, t(15, 7, 0), t(16, 12, 0), &zone), Due::Skip);
        assert_eq!(next(&once, t(15, 7, 0), t(16, 12, 0), &zone), None);
        assert_eq!(
            due(&once, t(15, 12, 0), t(15, 12, 1), &zone),
            Due::Never,
            "it ran"
        );
        assert_eq!(next(&once, t(15, 12, 0), t(15, 12, 1), &zone), None);

        // Interval: so long after the last run ended; late is still once.
        let hourly = Schedule::Interval { minutes: 60 };
        assert_eq!(
            due(&hourly, t(15, 7, 0), t(15, 7, 59), &zone),
            Due::Wait(t(15, 8, 0))
        );
        assert_eq!(
            due(&hourly, t(15, 7, 0), t(15, 8, 0), &zone),
            Due::Run(t(15, 8, 0))
        );
        assert_eq!(
            due(&hourly, t(10, 7, 0), t(15, 8, 0), &zone),
            Due::Run(t(10, 8, 0))
        );
        assert_eq!(
            due(&hourly, t(15, 8, 5), t(15, 8, 6), &zone),
            Due::Wait(t(15, 9, 5))
        );

        // The clock was set back a week: the task does not wait a week longer.
        assert_eq!(
            due(&hourly, t(22, 7, 0), t(15, 7, 0), &zone),
            Due::Wait(t(15, 8, 0))
        );
        assert_eq!(
            due(&eight, t(22, 7, 0), t(15, 7, 0), &zone),
            Due::Wait(t(15, 8, 0))
        );
    }

    #[test]
    fn the_real_zone_answers() {
        // Whatever this computer is set to: an offset a zone can have, and
        // 08:00 comes within a day and a bit (a clock change included).
        let offset = Local.offset_at(now_ms() as i64);
        assert!((-12 * 3600..=14 * 3600).contains(&offset));
        let now = now_ms() as i64;
        let at = next_daily(&Local, now, 480, &[]).unwrap();
        assert!(at > now && at - now <= 25 * HOUR + 1);
    }

    // --- what a task may be ---

    fn params() -> Value {
        json!({ "id": "daily-review", "title": "Daily review", "prompt": "Prepare today's review list.",
                "schedule": { "kind": "daily", "time": "08:00", "days": [5, 1, 3, 1] } })
    }

    #[test]
    fn a_task_is_checked_field_by_field() {
        let task = definition(&params()).unwrap();
        assert!(task.enabled && task.agent.is_none());
        assert_eq!(
            task.schedule,
            daily("08:00", &[1, 3, 5]),
            "days in order, once each"
        );
        let with = |path: &str, value: Value| {
            let mut params = params();
            match params.pointer_mut(path) {
                Some(slot) => *slot = value,
                None => params[path.trim_start_matches('/')] = value,
            }
            params
        };
        let long_id = "a".repeat(64);
        let bad = [
            ("id", with("/id", json!(""))),
            ("id", with("/id", json!("-a"))),
            ("id", with("/id", json!("Daily"))),
            ("id", with("/id", json!("a_b"))),
            ("id", with("/id", json!("a/../b"))),
            ("id", with("/id", json!(long_id))),
            ("id", with("/id", json!(7))),
            ("title", with("/title", json!(""))),
            ("title", with("/title", json!("   "))),
            ("title", with("/title", json!("two\nlines"))),
            ("title", with("/title", json!("x".repeat(81)))),
            ("title", with("/title", Value::Null)),
            ("prompt", with("/prompt", json!(""))),
            ("prompt", with("/prompt", json!(" \n "))),
            ("prompt", with("/prompt", json!("x".repeat(8001)))),
            ("prompt", with("/prompt", json!(["x"]))),
            ("schedule.kind", with("/schedule", Value::Null)),
            ("schedule.kind", with("/schedule", json!("daily"))),
            (
                "schedule.kind",
                with("/schedule", json!({ "kind": "weekly" })),
            ),
            ("schedule.time", with("/schedule/time", json!("8:00"))),
            ("schedule.time", with("/schedule/time", json!("24:00"))),
            ("schedule.time", with("/schedule/time", json!(800))),
            ("schedule.days", with("/schedule/days", json!([7]))),
            ("schedule.days", with("/schedule/days", json!([-1]))),
            ("schedule.days", with("/schedule/days", json!(["mon"]))),
            ("schedule.days", with("/schedule/days", json!(1))),
            (
                "schedule.minutes",
                with("/schedule", json!({ "kind": "interval" })),
            ),
            (
                "schedule.minutes",
                with("/schedule", json!({ "kind": "interval", "minutes": 14 })),
            ),
            (
                "schedule.minutes",
                with("/schedule", json!({ "kind": "interval", "minutes": 10081 })),
            ),
            (
                "schedule.minutes",
                with("/schedule", json!({ "kind": "interval", "minutes": 15.5 })),
            ),
            (
                "schedule.minutes",
                with("/schedule", json!({ "kind": "interval", "minutes": "60" })),
            ),
            (
                "schedule.minutes",
                with(
                    "/schedule",
                    json!({ "kind": "interval", "minutes": 5_000_000_000u64 }),
                ),
            ),
            ("schedule.at", with("/schedule", json!({ "kind": "once" }))),
            (
                "schedule.at",
                with("/schedule", json!({ "kind": "once", "at": "tomorrow" })),
            ),
            (
                "schedule.at",
                with("/schedule", json!({ "kind": "once", "at": -5 })),
            ),
            ("enabled", with("/enabled", json!("yes"))),
            ("agent", with("/agent", json!(""))),
            ("agent", with("/agent", json!("claude code"))),
            ("agent", with("/agent", json!(1))),
        ];
        for (field, params) in &bad {
            let error = definition(params).unwrap_err();
            assert!(error.contains(&format!("`{field}`")), "{params}: {error}");
        }
        for ok in [
            with("/title", json!("每天的复习")),
            with("/title", json!("x".repeat(80))),
            with("/prompt", json!("长".repeat(8000))),
            with("/id", json!("a".repeat(63))),
            with("/id", json!("7")),
            with("/schedule", json!({ "kind": "daily", "time": "00:00" })),
            with(
                "/schedule",
                json!({ "kind": "daily", "time": "23:59", "days": [] }),
            ),
            with("/schedule", json!({ "kind": "interval", "minutes": 15 })),
            with("/schedule", json!({ "kind": "interval", "minutes": 10080 })),
            with("/schedule", json!({ "kind": "once", "at": 1 })),
            with("/enabled", json!(false)),
            with("/agent", json!("claude")),
            with("/agent", Value::Null),
        ] {
            assert!(definition(&ok).is_ok(), "{ok}");
        }
    }

    #[test]
    fn putting_a_task_keeps_what_it_has_and_counts_from_the_right_time() {
        let mut tasks = Vec::new();
        let wanted = definition(&params()).unwrap();
        let made = place(&mut tasks, &wanted, 1000).unwrap();
        assert_eq!((made.created, made.since, tasks.len()), (1000, 1000, 1));
        tasks[0].last = Some(Last {
            at: 1500,
            ended: 1600,
            status: "done".into(),
            session_id: Some("s".into()),
            summary: "ok".into(),
            refused: Vec::new(),
            seen: true,
            contained: false,
        });
        tasks[0].since = 1500;
        // A new title: the same task, its schedule counting on.
        let mut renamed = wanted.clone();
        renamed.title = "Review".into();
        let kept = place(&mut tasks, &renamed, 2000).unwrap();
        assert_eq!(
            (kept.created, kept.since, kept.title.as_str()),
            (1000, 1500, "Review")
        );
        assert_eq!(kept.last.as_ref().map(|l| l.ended), Some(1600));
        assert_eq!(tasks.len(), 1);
        // A new schedule counts from now.
        let mut moved = renamed.clone();
        moved.schedule = Schedule::Interval { minutes: 30 };
        assert_eq!(place(&mut tasks, &moved, 3000).unwrap().since, 3000);
        // Switched off, the count stays; switched on again, from then.
        let mut off = moved.clone();
        off.enabled = false;
        assert_eq!(place(&mut tasks, &off, 4000).unwrap().since, 3000);
        assert_eq!(place(&mut tasks, &moved, 5000).unwrap().since, 5000);

        // Once: in the future when put; the same one again may have passed.
        let mut once = wanted.clone();
        once.id = "launch".into();
        once.schedule = Schedule::Once { at: 6000 };
        assert_eq!(
            place(&mut tasks, &once, 6000).unwrap_err().0,
            INVALID_PARAMS
        );
        assert_eq!(tasks.len(), 1, "nothing was put");
        assert!(place(&mut tasks, &once, 5999).is_ok());
        once.title = "Launch day".into();
        assert!(
            place(&mut tasks, &once, 7000).is_ok(),
            "the same time, a new title"
        );
        once.schedule = Schedule::Once { at: 6500 };
        assert_eq!(
            place(&mut tasks, &once, 7000).unwrap_err().0,
            INVALID_PARAMS
        );

        // Sixteen at most; replacing one of them is still fine.
        for n in tasks.len()..MAX_TASKS {
            let mut more = wanted.clone();
            more.id = format!("t{n}");
            place(&mut tasks, &more, 8000).unwrap();
        }
        let mut one_more = wanted.clone();
        one_more.id = "one-more".into();
        assert_eq!(
            place(&mut tasks, &one_more, 8000).unwrap_err().0,
            POLICY_DENIED
        );
        assert!(place(&mut tasks, &renamed, 8000).is_ok());
        assert_eq!(tasks.len(), MAX_TASKS);
    }

    // --- what is kept ---

    fn app_folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webacp-tasks-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".webacp")).unwrap();
        dir.canonicalize().unwrap()
    }

    fn put(dir: &Path, id: &str, now: u64) -> Task {
        let mut wanted = definition(&params()).unwrap();
        wanted.id = id.into();
        change(dir, |tasks| place(tasks, &wanted, now)).unwrap()
    }

    #[test]
    fn tasks_are_kept_whole_and_a_bad_file_holds_none() {
        let dir = app_folder("kept");
        assert!(load(&dir).is_empty(), "no file: no tasks");
        put(&dir, "b", 2000);
        put(&dir, "a", 1000);
        let ids: Vec<String> = load(&dir).into_iter().map(|t| t.id).collect();
        assert_eq!(ids, ["a", "b"], "oldest first");
        assert_eq!(scheduled(&dir), ["a", "b"]);
        let own: Vec<String> = std::fs::read_dir(dir.join(".webacp"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(own, ["tasks.json"], "nothing left beside it");
        // A change that is refused writes nothing.
        let before = std::fs::read_to_string(dir.join(FILE)).unwrap();
        let refused = change(&dir, |tasks| {
            tasks.clear();
            Err::<(), _>((INVALID_PARAMS, "no".to_string()))
        });
        assert!(refused.is_err());
        assert_eq!(std::fs::read_to_string(dir.join(FILE)).unwrap(), before);

        // Not JSON, not the right shape, empty: no tasks, and the next put works.
        for text in ["{ not json", "[1, 2]", "", "{\"tasks\": 5}", "null"] {
            std::fs::write(dir.join(FILE), text).unwrap();
            assert!(load(&dir).is_empty(), "{text:?}");
        }
        put(&dir, "again", 3000);
        assert_eq!(load(&dir).len(), 1);
        // What could not be read was not written over: it is beside the new file.
        assert_eq!(
            std::fs::read_to_string(dir.join(".webacp/tasks.json.unreadable")).unwrap(),
            "null"
        );

        // Written by hand (an agent can): what a page could not put is left out.
        let good = serde_json::to_value(&load(&dir)[0]).unwrap();
        let with = |change: &dyn Fn(&mut Value)| {
            let mut task = good.clone();
            change(&mut task);
            task
        };
        let entries = json!({ "tasks": [
            with(&|t| { t["id"] = json!("fast"); t["schedule"] = json!({ "kind": "interval", "minutes": 1 }) }),
            with(&|t| t["id"] = json!("../../etc")),
            with(&|t| { t["id"] = json!("long"); t["prompt"] = json!("x".repeat(9000)) }),
            with(&|t| { t["id"] = json!("odd"); t["schedule"] = json!({ "kind": "hourly" }) }),
            with(&|t| { t["id"] = json!("no-times"); t.as_object_mut().unwrap().remove("since"); }),
            "not a task", 7,
            good.clone(),
            good.clone(),
            with(&|t| { t["id"] = json!("fine"); t["last"] = json!({ "at": 1, "ended": 2, "status": "needs_you", "sessionId": null,
                "summary": "two\nlines", "refused": (0..20).map(|n| format!("r{n}")).collect::<Vec<_>>() }) }),
        ] });
        std::fs::write(dir.join(FILE), entries.to_string()).unwrap();
        let kept = load(&dir);
        assert_eq!(
            kept.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["again", "fine"],
            "the valid ones, each id once"
        );
        let last = kept[1].last.as_ref().unwrap();
        assert_eq!(
            (last.refused.len(), last.summary.as_str(), last.seen),
            (MAX_REFUSED, "two lines", false)
        );
        assert!(!last.contained, "a result from before the field was kept");
        // More than an app may have: the first sixteen.
        let many: Vec<Value> = (0..40)
            .map(|n| with(&|t| t["id"] = json!(format!("t{n}"))))
            .collect();
        std::fs::write(dir.join(FILE), json!({ "tasks": many }).to_string()).unwrap();
        assert_eq!(load(&dir).len(), MAX_TASKS);
        std::fs::write(dir.join(FILE), vec![b' '; MAX_FILE_BYTES as usize + 1]).unwrap();
        assert!(load(&dir).is_empty(), "too large to be tasks");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_tasks_file_is_never_read_or_written_through_a_link() {
        use std::os::unix::fs::symlink;
        let dir = app_folder("links");
        let outside = app_folder("links-outside");
        put(&outside, "theirs", 1000);
        let theirs = std::fs::read_to_string(outside.join(FILE)).unwrap();

        // tasks.json is a link to another app's tasks.
        symlink(outside.join(FILE), dir.join(FILE)).unwrap();
        assert!(load(&dir).is_empty(), "not read through the link");
        let mut wanted = definition(&params()).unwrap();
        wanted.id = "mine".into();
        let refused = change(&dir, |tasks| place(tasks, &wanted, 2000));
        assert_eq!(refused.unwrap_err().0, POLICY_DENIED);
        assert_eq!(std::fs::read_to_string(outside.join(FILE)).unwrap(), theirs);
        std::fs::remove_file(dir.join(FILE)).unwrap();

        // A link to nothing: writing would make the file it points at.
        symlink(outside.join("made.json"), dir.join(FILE)).unwrap();
        assert!(change(&dir, |tasks| place(tasks, &wanted, 2000)).is_err());
        assert!(!outside.join("made.json").exists());
        std::fs::remove_file(dir.join(FILE)).unwrap();

        // .webacp itself is a link.
        std::fs::remove_dir_all(dir.join(".webacp")).unwrap();
        symlink(outside.join(".webacp"), dir.join(".webacp")).unwrap();
        assert!(load(&dir).is_empty());
        assert!(change(&dir, |tasks| place(tasks, &wanted, 2000)).is_err());
        assert_eq!(std::fs::read_to_string(outside.join(FILE)).unwrap(), theirs);
        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }

    // --- what a run may do ---

    fn ask(kind: &str, path: &str) -> Value {
        json!({ "kind": kind, "title": "T", "locations": [{ "path": path }] })
    }

    #[test]
    fn a_run_reads_the_folder_and_changes_what_is_not_hidden() {
        let dir = app_folder("may");
        std::fs::create_dir_all(dir.join("data")).unwrap();
        std::fs::write(dir.join("data/today.md"), "x").unwrap();
        let full = |path: &str| dir.join(path).display().to_string();
        let may = |kind: &str, path: &str| permitted(&ask(kind, path), &dir);

        for path in [
            "data/today.md",
            "data/new.md",
            "notes.md",
            "new/deep/er.md",
            "AGENTS.md",
            "data",
        ] {
            assert_eq!(may("edit", path), Ok(()), "{path}");
            assert_eq!(may("edit", &full(path)), Ok(()), "{path}");
            assert_eq!(may("delete", path), Ok(()), "{path}");
        }
        for path in [
            "data/today.md",
            ".webacp/tasks.json",
            ".webacp/conversations/s.jsonl",
            ".",
            "",
        ] {
            assert_eq!(may("read", &full(path)), Ok(()), "{path}");
            assert_eq!(may("search", &full(path)), Ok(()), "{path}");
        }
        assert_eq!(may("read", "data/today.md"), Ok(()));
        // The place may be in the tool's input only, or in its diff.
        let write = json!({ "kind": "edit", "title": "Write", "rawInput": { "file_path": full("data/new.md"), "content": "…" } });
        assert_eq!(permitted(&write, &dir), Ok(()));
        let patch = json!({ "kind": "edit", "locations": [{ "path": "notes.md" }],
            "content": [{ "type": "diff", "path": full("data/renamed.md"), "oldText": "a", "newText": "b" }, { "type": "content", "content": { "type": "text", "text": "…" } }] });
        assert_eq!(permitted(&patch, &dir), Ok(()));
        // Claude Code's notebook tool says "other".
        let notebook = |path: &str| json!({ "kind": "other", "title": "NotebookEdit", "rawInput": { "notebook_path": path } });
        assert_eq!(permitted(&notebook("data/n.ipynb"), &dir), Ok(()));
        assert!(permitted(&notebook(".webacp/n.ipynb"), &dir).is_err());
        assert!(permitted(&notebook("/tmp/n.ipynb"), &dir).is_err());

        // Hidden: the device's own corner, and anything named with a dot.
        for path in [
            ".webacp/tasks.json",
            ".webacp/setup.json",
            ".webacp",
            ".env",
            "data/.hidden",
            ".git/config",
            "a/.b/c",
            ".WEBACP/x",
        ] {
            let line = may("edit", path).unwrap_err();
            assert_eq!(line, format!("change a hidden file: {path}"));
            assert!(may("edit", &full(path)).is_err(), "{path}");
            assert!(may("delete", &full(path)).is_err(), "{path}");
        }
        assert_eq!(
            may("delete", &dir.display().to_string()).unwrap_err(),
            format!("change the app's folder itself: {}", dir.display())
        );
        assert!(may("edit", ".").is_err());

        // Outside, by every way of writing it.
        let parent = dir.parent().unwrap().display().to_string();
        let sibling = format!("{}-outside/x", dir.display());
        for path in [
            "/etc/hosts",
            "/tmp/x",
            "../x",
            "data/../../x",
            "data/../notes.md",
            &format!("{}/../x", dir.display()),
            &format!("{}/data/../../x", dir.display()),
            &parent,
            &sibling,
            "~/x/../../y",
            "~/notes.md",
            "~",
            "~root/x",
            "data/\0/x",
        ] {
            for kind in ["edit", "delete", "read", "search"] {
                assert!(may(kind, path).is_err(), "{kind} {path}");
            }
        }
        assert_eq!(
            may("edit", "/etc/hosts").unwrap_err(),
            "change a file outside the app's folder: /etc/hosts"
        );
        assert_eq!(
            may("read", "/etc/hosts").unwrap_err(),
            "read a file outside the app's folder: /etc/hosts"
        );
        // One place outside among several is enough.
        let two = json!({ "kind": "edit", "locations": [{ "path": "notes.md" }, { "path": "/etc/hosts" }] });
        assert!(permitted(&two, &dir).is_err());
        let both = json!({ "kind": "edit", "locations": [{ "path": "notes.md" }], "rawInput": { "path": "/etc/hosts" } });
        assert!(permitted(&both, &dir).is_err());

        // It must say where.
        assert_eq!(
            permitted(&json!({ "kind": "edit", "title": "Edit" }), &dir).unwrap_err(),
            "change files without saying which: Edit"
        );
        assert_eq!(
            permitted(
                &json!({ "kind": "read", "title": "Read", "locations": [{}] }),
                &dir
            )
            .unwrap_err(),
            "read files without saying which: Read"
        );
        assert!(permitted(&Value::Null, &dir).is_err());
        assert!(permitted(&json!({}), &dir).is_err());
        assert!(permitted(&json!("edit data/x"), &dir).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_run_does_nothing_else() {
        let dir = app_folder("refused");
        let inside = dir.join("notes.md").display().to_string();
        let refused = |call: Value| permitted(&call, &dir).unwrap_err();
        // Commands, wherever they say they run.
        assert_eq!(
            refused(
                json!({ "kind": "execute", "title": "`curl https://x.example`", "rawInput": { "command": "curl https://x.example" }, "locations": [{ "path": inside }] })
            ),
            "run a command: curl https://x.example"
        );
        assert_eq!(
            refused(json!({ "kind": "execute", "title": "ls" })),
            "run a command: ls"
        );
        assert_eq!(
            refused(json!({ "kind": "execute", "rawInput": { "command": ["rm", "-rf", "/"] } })),
            "run a command: rm -rf /"
        );
        // A call that does not say what it is, is not taken for a file change.
        assert_eq!(
            refused(
                json!({ "title": "Write", "rawInput": { "file_path": inside, "content": "…" } })
            ),
            "use a tool that does not say what it does: Write"
        );
        assert_eq!(
            refused(
                json!({ "title": "create_file", "rawInput": { "owner": "o", "repo": "r", "path": "README.md" } })
            ),
            "use a tool that does not say what it does: create_file"
        );
        // A command or an address, whatever the call says it is.
        for kind in ["read", "search", "edit", "delete", "other"] {
            assert_eq!(
                refused(
                    json!({ "kind": kind, "rawInput": { "command": ["sh", "-c", "id"], "notebook_path": inside }, "locations": [{ "path": inside }] })
                ),
                "run a command: sh -c id",
                "{kind}"
            );
            assert_eq!(
                refused(
                    json!({ "kind": kind, "rawInput": { "url": "https://x.example/a" }, "locations": [{ "path": inside }] })
                ),
                "use the network: https://x.example/a",
                "{kind}"
            );
        }
        // A patch that renames a file out of the folder, or into the
        // device's corner: the new name is in its diff, or in its input.
        assert_eq!(
            refused(
                json!({ "kind": "edit", "locations": [{ "path": inside }], "content": [{ "type": "diff", "path": "/etc/hosts", "newText": "x" }] })
            ),
            "change a file outside the app's folder: /etc/hosts"
        );
        assert_eq!(
            refused(
                json!({ "kind": "edit", "locations": [{ "path": inside }], "content": [{ "type": "diff", "path": ".webacp/tasks.json", "newText": "x" }] })
            ),
            "change a hidden file: .webacp/tasks.json"
        );
        for key in ["move_path", "new_path", "filePath", "destination_path"] {
            let mut call =
                json!({ "kind": "edit", "locations": [{ "path": inside }], "rawInput": {} });
            call["rawInput"][key] = json!("../elsewhere.md");
            assert!(permitted(&call, &dir).is_err(), "{key}");
        }
        // No kind, and it carries a command or an address: said as that.
        assert_eq!(
            refused(
                json!({ "title": "Bash", "rawInput": { "command": "cat notes.md", "path": inside } })
            ),
            "run a command: cat notes.md"
        );
        assert_eq!(
            refused(
                json!({ "title": "Fetch", "rawInput": { "url": "https://x.example/a", "path": inside } })
            ),
            "use the network: https://x.example/a"
        );
        assert_eq!(
            refused(
                json!({ "kind": "fetch", "title": "Fetch https://x.example", "locations": [{ "path": inside }] })
            ),
            "use the network: Fetch https://x.example"
        );
        assert_eq!(
            refused(
                json!({ "kind": "move", "title": "Move notes.md", "locations": [{ "path": inside }] })
            ),
            "move a file: Move notes.md"
        );
        for kind in ["think", "switch_mode", "other", "EDIT", "write"] {
            let line =
                refused(json!({ "kind": kind, "title": "X", "locations": [{ "path": inside }] }));
            assert_eq!(line, format!("use a tool ({kind}): X"));
        }
        // A line for the person is one line, and short.
        let long = refused(
            json!({ "kind": "execute", "rawInput": { "command": format!("echo {}\nrm x", "a".repeat(500)) } }),
        );
        assert_eq!(long.chars().count(), MAX_LINE);
        assert!(long.ends_with('…') && !long.contains('\n'));
        assert_eq!(
            one_line("x".repeat(MAX_LINE).as_str()).chars().count(),
            MAX_LINE
        );
        assert!(!one_line("x".repeat(MAX_LINE).as_str()).ends_with('…'));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn links_do_not_lead_a_run_out_or_into_what_is_hidden() {
        use std::os::unix::fs::symlink;
        let dir = app_folder("run-links");
        let outside = app_folder("run-links-outside");
        std::fs::write(outside.join("secret"), "s").unwrap();
        std::fs::create_dir_all(dir.join("data")).unwrap();
        symlink(&outside, dir.join("away")).unwrap();
        symlink(outside.join("secret"), dir.join("data/secret")).unwrap();
        symlink(dir.join(".webacp"), dir.join("own")).unwrap();
        symlink(dir.join("data"), dir.join(".shadow")).unwrap();
        symlink(outside.join("nothing-here"), dir.join("dangling")).unwrap();
        symlink(dir.join("data"), dir.join("same")).unwrap();
        let may = |kind: &str, path: &str| permitted(&ask(kind, path), &dir);
        for path in [
            "away/new.md",
            "away/secret",
            "away",
            "data/secret",
            "dangling",
            "dangling/x",
        ] {
            assert!(may("edit", path).is_err(), "edit {path}");
            assert!(may("read", path).is_err(), "read {path}");
            assert!(
                may("delete", &dir.join(path).display().to_string()).is_err(),
                "delete {path}"
            );
        }
        assert!(!outside.join("new.md").exists());
        // A link to the device's corner: read, never changed.
        assert_eq!(may("read", "own/tasks.json"), Ok(()));
        assert_eq!(
            may("edit", "own/tasks.json").unwrap_err(),
            "change a hidden file: own/tasks.json"
        );
        assert!(
            may("edit", ".shadow/x.md").is_err(),
            "a hidden name, wherever it leads"
        );
        // A link that stays inside is as good as where it leads.
        assert_eq!(may("edit", "same/new.md"), Ok(()));
        // The folder named by another way to it (a link to the folder itself).
        let alias = outside.join("alias");
        symlink(&dir, &alias).unwrap();
        assert_eq!(
            may("edit", &alias.join("data/x.md").display().to_string()),
            Ok(())
        );
        assert!(
            may(
                "edit",
                &alias.join(".webacp/tasks.json").display().to_string()
            )
            .is_err()
        );
        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn the_result_is_the_first_line_that_says_something() {
        assert_eq!(
            summary("12 cards due; list is in data/today.md\n\nDetails…"),
            "12 cards due; list is in data/today.md"
        );
        assert_eq!(summary("\n\n## Result\n- 3 new"), "Result");
        assert_eq!(summary("**Done:** 3 new cards**"), "Done:** 3 new cards");
        assert_eq!(summary("---\n* item one"), "item one");
        assert_eq!(summary("> quoted\nrest"), "quoted");
        assert_eq!(summary(""), "");
        assert_eq!(summary(" \n\t\n---\n"), "");
        let long = summary(&"字".repeat(500));
        assert_eq!(long.chars().count(), MAX_LINE);
        assert!(long.ends_with('…'));
        assert!(device_block("a <b> </webacp-task> c", true).contains("\"a b /webacp-task c\""));
        // It says of the rest only what holds for the agent in use.
        let (contained, open) = (device_block("T", true), device_block("T", false));
        assert!(
            contained.contains("is not available or is refused in this run")
                && !contained.contains("unasked")
        );
        assert!(
            open.contains("is refused when you ask for it")
                && open.contains("must not do it unasked either")
        );
        assert_eq!(
            plain_result("needs_you", "zh"),
            "已结束，但有些步骤被拒绝了，需要你来处理。"
        );
        assert_eq!(plain_result("failed", "fr"), "The run failed.");
    }

    // --- the device ---

    /// The fake agent: this test binary, started again as an ACP agent
    /// (`AgentRun` starts a process). It asks for what its prompt tells it
    /// to and writes what it is let.
    #[test]
    fn fake_agent() {
        let Some(log) = std::env::var_os("WEBACP_TEST_AGENT_LOG") else {
            return;
        };
        // The test harness has written this test's name on the line: start a new one.
        println!();
        let say = |message: Value| println!("{message}");
        let mut lines = std::io::stdin().lines();
        let mut next = 100;
        let mut cwd = PathBuf::new();
        while let Some(Ok(line)) = lines.next() {
            let Ok(m) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let id = m["id"].clone();
            match m["method"].as_str() {
                Some("initialize") => say(
                    json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": 1, "agentCapabilities": {} } }),
                ),
                Some("session/new") => {
                    cwd = PathBuf::from(m["params"]["cwd"].as_str().unwrap());
                    // What it was asked to open, for the test to look at.
                    std::fs::write(
                        format!("{}.new", log.to_string_lossy()),
                        m["params"].to_string(),
                    )
                    .unwrap();
                    // WEBACP_TEST_AGENT_MODE: the mode it says a new session is in.
                    // WEBACP_TEST_AGENT_SESSION: the end of its session's id.
                    let name = std::env::var("WEBACP_TEST_AGENT_SESSION").unwrap_or("1".into());
                    let mut result = json!({ "sessionId": format!("fake-session-{name}") });
                    if let Ok(mode) = std::env::var("WEBACP_TEST_AGENT_MODE") {
                        result["modes"] = json!({ "currentModeId": mode, "availableModes": [] });
                    }
                    say(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
                }
                // WEBACP_TEST_AGENT_SETS_MODE: whether its mode can be set.
                Some("session/set_mode")
                    if std::env::var_os("WEBACP_TEST_AGENT_SETS_MODE").is_some() =>
                {
                    let mode = m["params"]["modeId"].as_str().unwrap_or_default();
                    std::fs::write(format!("{}.mode", log.to_string_lossy()), mode).unwrap();
                    say(json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
                }
                Some("session/prompt") => {
                    let session = m["params"]["sessionId"].clone();
                    let blocks: Vec<String> = m["params"]["prompt"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|b| b["text"].as_str().unwrap_or_default().to_string())
                        .collect();
                    std::fs::write(
                        &log,
                        json!({ "blocks": blocks, "prompt": m["params"]["prompt"] }).to_string(),
                    )
                    .unwrap();
                    let update = |update: Value| json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session, "update": update } });
                    if blocks.last().is_some_and(|b| b.contains("HANG")) {
                        // A run that never ends (until its task is removed).
                        while let Some(Ok(_)) = lines.next() {}
                        return;
                    }
                    say(update(
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Looking at the cards.\n" } }),
                    ));
                    // (kind, in the request?, title, rawInput, locations, then written if allowed)
                    let asks = [
                        (
                            "execute",
                            true,
                            "curl https://example.com/cards",
                            json!({ "command": "curl https://example.com/cards" }),
                            json!([]),
                            None,
                        ),
                        (
                            "edit",
                            false,
                            "Write data/today.md",
                            json!({ "file_path": cwd.join("data/today.md"), "content": "12 cards" }),
                            json!([{ "path": cwd.join("data/today.md") }]),
                            Some("data/today.md"),
                        ),
                        (
                            "edit",
                            true,
                            "Write .webacp/tasks.json",
                            json!({}),
                            json!([{ "path": ".webacp/tasks.json" }]),
                            Some(".webacp/tasks.json"),
                        ),
                        (
                            "edit",
                            true,
                            "Write /tmp/elsewhere.md",
                            json!({}),
                            json!([{ "path": "/tmp/webacp-task-elsewhere.md" }]),
                            Some("/tmp/webacp-task-elsewhere.md"),
                        ),
                    ];
                    for (kind, in_request, title, raw, locations, write) in asks {
                        next += 1;
                        let call = format!("call-{next}");
                        say(update(
                            json!({ "sessionUpdate": "tool_call", "toolCallId": call, "title": title, "kind": kind, "rawInput": raw, "locations": locations }),
                        ));
                        // As Claude Code's adapter does for a file tool: the request names the call, not its kind or place.
                        let tool_call = if in_request {
                            json!({ "toolCallId": call, "title": title, "kind": kind, "rawInput": raw, "locations": locations })
                        } else {
                            json!({ "toolCallId": call, "title": title, "rawInput": raw })
                        };
                        say(
                            json!({ "jsonrpc": "2.0", "id": next, "method": "session/request_permission", "params": { "sessionId": session, "toolCall": tool_call,
                            "options": [{ "optionId": "always", "kind": "allow_always", "name": "Always" }, { "optionId": "yes", "kind": "allow_once", "name": "Yes" },
                                        { "optionId": "never", "kind": "reject_always", "name": "Never" }, { "optionId": "no", "kind": "reject_once", "name": "No" }] } }),
                        );
                        let answer: Value = loop {
                            let line = lines.next().unwrap().unwrap();
                            let m: Value = serde_json::from_str(&line).unwrap();
                            if m["id"] == json!(next) {
                                break m["result"]["outcome"].clone();
                            }
                        };
                        std::fs::OpenOptions::new()
                            .append(true)
                            .create(true)
                            .open(format!("{}.answers", log.to_string_lossy()))
                            .unwrap()
                            .write_all(
                                format!(
                                    "{title} => {}\n",
                                    answer["optionId"].as_str().unwrap_or("cancelled")
                                )
                                .as_bytes(),
                            )
                            .unwrap();
                        if answer["optionId"] == "yes"
                            && let Some(path) = write
                        {
                            std::fs::write(cwd.join(path), "12 cards").unwrap();
                        }
                    }
                    // What a real agent also tries: the client's own file and terminal methods.
                    next += 1;
                    say(
                        json!({ "jsonrpc": "2.0", "id": next, "method": "fs/write_text_file", "params": { "sessionId": session, "path": "/tmp/webacp-task-fs.md", "content": "x" } }),
                    );
                    say(update(
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "## 12 cards due; list is in data/today.md\n\nI could not fetch new cards: " } }),
                    ));
                    say(update(
                        json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "the network was refused." } }),
                    ));
                    say(
                        json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
                    );
                }
                Some(other) if !id.is_null() => say(
                    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("no {other} here") } }),
                ),
                _ => {}
            }
        }
    }

    struct Device {
        cfg: Arc<Config>,
        outbox: Arc<crate::push::fake::Outbox>,
        base: PathBuf,
        log: PathBuf,
    }

    impl Drop for Device {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    /// A device in a folder of its own, with the fake agent and a push
    /// service that sends nothing. `a.example` and `b.example` are paired.
    async fn device(name: &str, tasks: TasksConfig) -> Device {
        let base =
            std::env::temp_dir().join(format!("webacp-tasks-dev-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("apps")).unwrap();
        let home = Home::at(base.join("home"));
        let pairing = |key: &str, origin: &str| Pairing {
            key: key.into(),
            origin: Some(origin.into()),
            name: "App".into(),
            created: 1,
        };
        home.save_pairings(&[
            pairing("key-desk", "https://a.example"),
            pairing("key-phone", "https://a.example"),
            pairing("key-b", "https://b.example"),
        ])
        .unwrap();
        let log = base.join("agent.json");
        let fake = AgentSpec {
            id: "fake".into(),
            name: "Fake".into(),
            command: std::env::current_exe().unwrap().display().to_string(),
            args: [
                "--exact",
                "workspace::tasks::tests::fake_agent",
                "--nocapture",
                "--test-threads=1",
            ]
            .map(String::from)
            .to_vec(),
            env: vec![("WEBACP_TEST_AGENT_LOG".into(), log.display().to_string())],
            ask_mode: None,
            denied_modes: Vec::new(),
            detect: Default::default(),
            custom: true,
            npm: None,
            // How this agent starts for a run nobody watches.
            unattended_meta: Some(fake_unattended()),
        };
        // Built-in agents as webacp may know them: one it cannot make ask;
        // two with a mode that asks, which a new session is not in ("auto"),
        // and only one of them lets it be set.
        let with = |id: &str, ask: Option<&str>, more: &[(&str, &str)]| AgentSpec {
            id: id.into(),
            name: id.into(),
            env: fake
                .env
                .iter()
                .cloned()
                .chain(more.iter().map(|(k, v)| (k.to_string(), v.to_string())))
                .collect(),
            ask_mode: ask.map(str::to_owned),
            custom: false,
            // The device knows no way to start these contained.
            unattended_meta: None,
            ..fake.clone()
        };
        let silent = AgentSpec {
            env: Vec::new(),
            ..with("silent", None, &[])
        };
        let auto = [("WEBACP_TEST_AGENT_MODE", "auto")];
        let stubborn = with("stubborn", Some("careful"), &auto);
        let careful = with(
            "careful",
            Some("careful"),
            &[auto[0], ("WEBACP_TEST_AGENT_SETS_MODE", "1")],
        );
        // The same agent as a page starts it: its session has another id.
        let paged = AgentSpec {
            id: "paged".into(),
            env: fake
                .env
                .iter()
                .cloned()
                .chain([("WEBACP_TEST_AGENT_SESSION".to_string(), "page".to_string())])
                .collect(),
            ..fake.clone()
        };
        let agents = vec![silent, fake, stubborn, careful, paged];
        let (push, outbox) = crate::push::Push::fake(&[]);
        let mut tasks = Tasks::with_zone(&tasks, Box::new(fixed(0)));
        tasks.again = Duration::from_millis(100);
        let cfg = Config::for_tests(home, base.join("apps"), agents, tasks, push).await;
        Device {
            cfg,
            outbox,
            base,
            log,
        }
    }

    fn fake_unattended() -> Value {
        json!({ "fakeAgent": { "options": { "settingSources": [], "tools": ["Read", "Write"] } } })
    }

    /// The `session/new` the fake agent got last.
    fn opened(device: &Device) -> Value {
        let text = std::fs::read_to_string(format!("{}.new", device.log.display())).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    fn app(origin: &str) -> App {
        App {
            name: super::super::dir_name(Some(origin), "").unwrap(),
            origin: Some(origin.into()),
            label: origin.into(),
        }
    }

    fn task_params(id: &str, schedule: Value) -> Value {
        json!({ "id": id, "title": "Daily review", "prompt": "Prepare today's review list.", "schedule": schedule, "agent": "fake" })
    }

    #[tokio::test]
    async fn a_page_sees_and_changes_only_its_own_apps_tasks() {
        let device = device("scoping", TasksConfig::default()).await;
        let cfg = &device.cfg;
        let (a, b) = (app("https://a.example"), app("https://b.example"));
        let mut page_a = cfg.pages.watch(1, &a.name, Some("key-desk"));
        let mut page_b = cfg.pages.watch(2, &b.name, Some("key-b"));
        let call = |app: &App, method: &str, params: Value| handle(cfg, app, method, &params);

        // Nothing yet, and no folder made by asking.
        let listed = call(&a, "_webacp/tasks", Value::Null).unwrap();
        assert_eq!(listed["tasks"], json!([]));
        assert_eq!(listed["limits"], json!({ "tasks": 16, "minInterval": 15 }));
        assert_eq!(listed["utcOffset"], 0);
        assert!(listed["now"].as_u64().unwrap() > 1_700_000_000_000);
        assert!(!cfg.apps_dir.join("a.example").exists());
        assert_eq!(
            call(&a, "_webacp/tasks/remove", json!({ "id": "x" })).unwrap(),
            json!({ "removed": false })
        );
        assert_eq!(
            call(&a, "_webacp/tasks/seen", Value::Null).unwrap(),
            json!({})
        );

        // An invalid task writes nothing, not even the folder.
        let refused = call(
            &a,
            "_webacp/tasks/put",
            task_params("Bad Id", json!({ "kind": "interval", "minutes": 60 })),
        );
        assert_eq!(refused.unwrap_err().0, INVALID_PARAMS);
        let refused = call(
            &a,
            "_webacp/tasks/put",
            task_params("past", json!({ "kind": "once", "at": 5 })),
        );
        assert_eq!(refused.unwrap_err().0, INVALID_PARAMS);
        assert!(!cfg.apps_dir.join("a.example").exists());

        // Put makes the folder and tells the app's pages, not another app's.
        let put = call(
            &a,
            "_webacp/tasks/put",
            task_params("review", json!({ "kind": "interval", "minutes": 60 })),
        )
        .unwrap();
        let task = &put["task"];
        assert_eq!(task["id"], "review");
        assert_eq!(
            (
                task["enabled"].clone(),
                task["running"].clone(),
                task["last"].clone()
            ),
            (json!(true), json!(false), Value::Null)
        );
        assert_eq!(task["agent"], "fake");
        assert_eq!(
            task["next"].as_u64().unwrap(),
            task["created"].as_u64().unwrap() + 3_600_000
        );
        assert!(cfg.apps_dir.join("a.example/.webacp/tasks.json").is_file());
        assert!(
            cfg.apps_dir.join("a.example/AGENTS.md").is_file(),
            "the app's folder, whole"
        );
        let (method, told) = page_a.try_recv().unwrap();
        assert_eq!(method, CHANGED);
        assert_eq!(told, json!({ "id": "review", "task": task }));
        assert!(page_b.try_recv().is_err());

        // The other app: its own list, and no way to this one's task.
        assert_eq!(
            call(&b, "_webacp/tasks", Value::Null).unwrap()["tasks"],
            json!([])
        );
        assert_eq!(
            call(&b, "_webacp/tasks/remove", json!({ "id": "review" })).unwrap(),
            json!({ "removed": false })
        );
        assert_eq!(
            call(&b, "_webacp/tasks/run", json!({ "id": "review" }))
                .unwrap_err()
                .0,
            INVALID_PARAMS
        );
        assert_eq!(
            call(&b, "_webacp/tasks/seen", json!({ "ids": ["review"] })).unwrap(),
            json!({})
        );
        call(
            &b,
            "_webacp/tasks/put",
            task_params("review", json!({ "kind": "daily", "time": "09:30" })),
        )
        .unwrap();
        assert!(page_a.try_recv().is_err());
        assert_eq!(
            page_b.try_recv().unwrap().1["task"]["schedule"],
            json!({ "kind": "daily", "time": "09:30" })
        );
        let of_a = call(&a, "_webacp/tasks", Value::Null).unwrap();
        assert_eq!(of_a["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(
            of_a["tasks"][0]["schedule"],
            json!({ "kind": "interval", "minutes": 60 })
        );

        // Without an agent named, the field is left out.
        let mut plain = task_params("plain", json!({ "kind": "once", "at": now_ms() + 60_000 }));
        plain.as_object_mut().unwrap().remove("agent");
        plain["enabled"] = json!(false);
        let put = call(&a, "_webacp/tasks/put", plain).unwrap();
        assert!(put["task"].get("agent").is_none());
        assert_eq!(put["task"]["next"], Value::Null, "switched off");
        page_a.try_recv().unwrap();
        let listed = call(&a, "_webacp/tasks", Value::Null).unwrap();
        let order: Vec<&str> = listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(order, ["review", "plain"], "by when they were made");

        // Seen: of the ones named, or all.
        let dir = folder(cfg, &a).unwrap();
        change(&dir, |tasks| {
            for task in tasks.iter_mut() {
                task.last = Some(Last {
                    at: 1,
                    ended: 2,
                    status: "done".into(),
                    session_id: None,
                    summary: String::new(),
                    refused: Vec::new(),
                    seen: false,
                    contained: false,
                });
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(
            call(&a, "_webacp/tasks/seen", json!({ "ids": "review" }))
                .unwrap_err()
                .0,
            INVALID_PARAMS
        );
        call(
            &a,
            "_webacp/tasks/seen",
            json!({ "ids": ["review", "unknown"] }),
        )
        .unwrap();
        let seen = |cfg: &Arc<Config>| -> Vec<bool> {
            load(&folder(cfg, &a).unwrap())
                .iter()
                .map(|t| t.last.as_ref().unwrap().seen)
                .collect()
        };
        assert_eq!(seen(cfg), [true, false]);
        call(&a, "_webacp/tasks/seen", json!({})).unwrap();
        assert_eq!(seen(cfg), [true, true]);
        assert!(page_a.try_recv().is_err(), "seen is not announced");

        // Run: known ids only; a task that waits is not queued twice.
        assert_eq!(
            call(&a, "_webacp/tasks/run", json!({ "id": "nope" }))
                .unwrap_err()
                .0,
            INVALID_PARAMS
        );
        assert_eq!(
            call(&a, "_webacp/tasks/run", json!({})).unwrap_err().0,
            INVALID_PARAMS
        );
        assert_eq!(
            call(&a, "_webacp/tasks/run", json!({ "id": "review" })).unwrap(),
            json!({ "started": true })
        );
        assert_eq!(
            call(&a, "_webacp/tasks/run", json!({ "id": "review" }))
                .unwrap_err()
                .0,
            AGENT_UNAVAILABLE
        );
        // (No scheduler runs in this test: it stays queued.) Removing it takes it out.
        assert_eq!(
            call(&a, "_webacp/tasks/remove", json!({ "id": "review" })).unwrap(),
            json!({ "removed": true })
        );
        assert_eq!(
            page_a.try_recv().unwrap().1,
            json!({ "id": "review", "removed": true })
        );
        assert!(cfg.tasks.state.lock().unwrap().queue.is_empty());
        assert_eq!(
            call(&a, "_webacp/tasks/remove", json!({ "id": "review" })).unwrap(),
            json!({ "removed": false })
        );
        assert_eq!(
            call(&a, "_webacp/tasks/nope", Value::Null).unwrap_err().0,
            METHOD_NOT_FOUND
        );
    }

    #[tokio::test]
    async fn the_owner_can_turn_tasks_off() {
        let device = device(
            "off",
            TasksConfig {
                enabled: Some(false),
            },
        )
        .await;
        let cfg = &device.cfg;
        let a = app("https://a.example");
        let put = handle(
            cfg,
            &a,
            "_webacp/tasks/put",
            &task_params("review", json!({ "kind": "interval", "minutes": 60 })),
        );
        assert_eq!(put.unwrap_err().0, POLICY_DENIED);
        assert!(!cfg.apps_dir.join("a.example").exists());
        assert_eq!(
            handle(cfg, &a, "_webacp/tasks/run", &json!({ "id": "review" }))
                .unwrap_err()
                .0,
            POLICY_DENIED
        );
        // What was put before still shows (and can be removed), but has no next run.
        let (dir, _) =
            super::super::ensure(&cfg.apps_dir, &a.name, a.origin.as_deref(), &a.label).unwrap();
        put_task(&dir, "old");
        let listed = handle(cfg, &a, "_webacp/tasks", &Value::Null).unwrap();
        assert_eq!(
            (
                listed["tasks"][0]["id"].clone(),
                listed["tasks"][0]["next"].clone()
            ),
            (json!("old"), Value::Null)
        );
        scan(cfg, now_ms() + 30 * 24 * 3_600_000);
        assert!(
            cfg.tasks.state.lock().unwrap().queue.is_empty(),
            "and never becomes due"
        );
        assert_eq!(
            handle(cfg, &a, "_webacp/tasks/remove", &json!({ "id": "old" })).unwrap(),
            json!({ "removed": true })
        );
    }

    fn put_task(dir: &Path, id: &str) -> Task {
        let mut wanted = definition(&task_params(
            id,
            json!({ "kind": "interval", "minutes": 60 }),
        ))
        .unwrap();
        wanted.id = id.into();
        change(dir, |tasks| place(tasks, &wanted, now_ms())).unwrap()
    }

    #[tokio::test]
    async fn what_is_due_waits_in_order_once_and_only_for_apps_let_in() {
        let device = device("queue", TasksConfig::default()).await;
        let cfg = &device.cfg;
        let (a, b, gone) = (
            app("https://a.example"),
            app("https://b.example"),
            app("https://revoked.example"),
        );
        let mut dirs = Vec::new();
        for app in [&a, &b, &gone] {
            let (dir, _) =
                super::super::ensure(&cfg.apps_dir, &app.name, app.origin.as_deref(), &app.label)
                    .unwrap();
            dirs.push(dir);
        }
        // A year ago: what a page asks for now comes after all of it.
        let t0 = utc(2025, 12, 15, 7, 0) as u64;
        let set = |dir: &Path, id: &str, schedule: Schedule, enabled: bool| {
            let mut wanted = definition(&params()).unwrap();
            wanted.id = id.into();
            wanted.schedule = schedule;
            wanted.enabled = enabled;
            change(dir, |tasks| place(tasks, &wanted, t0)).unwrap();
        };
        set(&dirs[0], "nine", daily("09:00", &[]), true);
        set(&dirs[0], "eight", daily("08:00", &[]), true);
        set(&dirs[0], "off", daily("08:00", &[]), false);
        set(&dirs[0], "later", daily("23:00", &[]), true);
        set(
            &dirs[1],
            "half-past",
            Schedule::Interval { minutes: 90 },
            true,
        );
        set(&dirs[2], "theirs", daily("08:00", &[]), true);
        let waiting = |cfg: &Arc<Config>| -> Vec<String> {
            let state = cfg.tasks.state.lock().unwrap();
            state
                .queue
                .iter()
                .map(|j| format!("{}/{}", j.app.name, j.id))
                .collect()
        };
        scan(cfg, t0 + 30 * 60_000);
        assert!(waiting(cfg).is_empty(), "nothing is due at 07:30");
        // 10:00: three are due, in the order they were due; not the one
        // switched off, not the app that is not paired.
        let ten = t0 + 3 * 3_600_000;
        scan(cfg, ten);
        assert_eq!(
            waiting(cfg),
            ["a.example/eight", "b.example/half-past", "a.example/nine"]
        );
        scan(cfg, ten + 15_000);
        assert_eq!(waiting(cfg).len(), 3, "not queued twice");
        // One asked for by a page goes behind what was due before it.
        let asked = handle(cfg, &a, "_webacp/tasks/run", &json!({ "id": "later" }));
        assert!(asked.is_ok());
        assert_eq!(
            waiting(cfg).last().map(String::as_str),
            Some("a.example/later")
        );
        assert_eq!(
            handle(cfg, &a, "_webacp/tasks/run", &json!({ "id": "eight" }))
                .unwrap_err()
                .0,
            AGENT_UNAVAILABLE
        );

        // The pairing of b is revoked: its task no longer becomes due.
        cfg.tasks.state.lock().unwrap().queue.clear();
        let kept: Vec<Pairing> = cfg
            .home
            .pairings()
            .unwrap()
            .into_iter()
            .filter(|p| p.key != "key-b")
            .collect();
        cfg.home.save_pairings(&kept).unwrap();
        scan(cfg, ten);
        assert_eq!(waiting(cfg), ["a.example/eight", "a.example/nine"]);
        // Pairings that cannot be read: nothing runs.
        cfg.tasks.state.lock().unwrap().queue.clear();
        std::fs::write(cfg.home.dir().join("pairings.json"), "{").unwrap();
        scan(cfg, ten);
        assert!(waiting(cfg).is_empty());
        cfg.home.save_pairings(&kept).unwrap();

        // The clock was set back (the count starts in the future): counted
        // from now, not until the clock is there again.
        cfg.tasks.state.lock().unwrap().queue.clear();
        set(&dirs[0], "ahead", Schedule::Interval { minutes: 60 }, true);
        let since = |id: &str| {
            load(&dirs[0])
                .into_iter()
                .find(|t| t.id == id)
                .unwrap()
                .since
        };
        change(&dirs[0], |tasks| {
            for task in tasks.iter_mut() {
                task.since = if task.id == "ahead" {
                    ten + 7 * 24 * 3_600_000
                } else {
                    ten
                };
            }
            Ok(())
        })
        .unwrap();
        scan(cfg, ten);
        assert_eq!(since("ahead"), ten);
        scan(cfg, ten + 59 * 60_000);
        assert!(waiting(cfg).is_empty());
        scan(cfg, ten + 60 * 60_000);
        assert_eq!(waiting(cfg), ["a.example/ahead"]);
        cfg.tasks.state.lock().unwrap().queue.clear();
        change(&dirs[0], |tasks| {
            tasks.retain(|task| task.id != "ahead");
            for task in tasks.iter_mut() {
                task.since = t0;
            }
            Ok(())
        })
        .unwrap();

        // Off for a week: the daily ones run once each (the last time
        // missed); a `once` missed by more than a day is passed over for good.
        set(
            &dirs[0],
            "launch",
            Schedule::Once { at: t0 + 3_600_000 },
            true,
        );
        let week = t0 + 7 * 24 * 3_600_000 + 5 * 3_600_000; // the 22nd, 12:00
        scan(cfg, week);
        let state = cfg.tasks.state.lock().unwrap();
        let due: Vec<(&str, u64)> = state.queue.iter().map(|j| (j.id.as_str(), j.due)).collect();
        assert_eq!(
            due,
            [
                ("later", utc(2025, 12, 21, 23, 0) as u64),
                ("eight", utc(2025, 12, 22, 8, 0) as u64),
                ("nine", utc(2025, 12, 22, 9, 0) as u64)
            ]
        );
        drop(state);
        let launch = load(&dirs[0])
            .into_iter()
            .find(|t| t.id == "launch")
            .unwrap();
        assert_eq!(launch.since, week);
        assert_eq!(launch.view(cfg, &dirs[0], week)["next"], Value::Null);
    }

    /// Wait for the next notification to a page (a run is a real process).
    async fn told(page: &mut tokio::sync::mpsc::UnboundedReceiver<(String, Value)>) -> Value {
        let (method, params) = tokio::time::timeout(Duration::from_secs(60), page.recv())
            .await
            .expect("a notification in time")
            .expect("the page is still there");
        assert_eq!(method, CHANGED);
        params
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_task_runs_with_nobody_there_and_tells_how_it_went() {
        let device = device("run", TasksConfig::default()).await;
        let cfg = &device.cfg;
        let a = app("https://a.example");
        // The desk's page is connected; the phone's is not. Both subscribed.
        let mut desk = cfg.pages.watch(1, &a.name, Some("key-desk"));
        let mut other_app = cfg.pages.watch(2, "b.example", Some("key-b"));
        let (desk_browser, phone) = (Browser::new(1), Browser::new(2));
        let mut phone_subscription =
            phone.subscription("https://updates.push.services.mozilla.com/wpush/v2/phone");
        phone_subscription["lang"] = json!("zh");
        cfg.push
            .subscribe(&cfg.home, &a.name, "key-phone", &phone_subscription)
            .unwrap();
        cfg.push
            .subscribe(
                &cfg.home,
                &a.name,
                "key-desk",
                &desk_browser.subscription("https://fcm.googleapis.com/fcm/send/desk"),
            )
            .unwrap();
        // A browser that subscribed and was revoked since.
        cfg.push
            .subscribe(
                &cfg.home,
                &a.name,
                "key-revoked",
                &Browser::new(3).subscription("https://fcm.googleapis.com/fcm/send/revoked"),
            )
            .unwrap();
        let (pushed_tx, mut pushed) = tokio::sync::mpsc::unbounded_channel();
        *device.outbox.told.lock().unwrap() = Some(pushed_tx);

        // The app's own rules reach the run as they reach a page's session.
        let (dir, _) =
            super::super::ensure(&cfg.apps_dir, &a.name, a.origin.as_deref(), &a.label).unwrap();
        super::super::app::apply(&dir, &json!({ "rules": "Cards live in data/cards.md." }))
            .unwrap();
        std::fs::create_dir_all(dir.join("data")).unwrap();

        spawn(cfg.clone());
        let put = handle(
            cfg,
            &a,
            "_webacp/tasks/put",
            &task_params("daily-review", json!({ "kind": "interval", "minutes": 60 })),
        )
        .unwrap();
        let since = put["task"]["next"].as_u64().unwrap() - 3_600_000;
        assert_eq!(told(&mut desk).await["task"]["running"], false, "put");
        assert_eq!(
            handle(
                cfg,
                &a,
                "_webacp/tasks/run",
                &json!({ "id": "daily-review" })
            )
            .unwrap(),
            json!({ "started": true })
        );

        let started = told(&mut desk).await;
        assert_eq!(
            (
                started["id"].clone(),
                started["task"]["running"].clone(),
                started["task"]["last"].clone()
            ),
            (json!("daily-review"), json!(true), Value::Null)
        );
        assert_eq!(cfg.tasks.running(), Some(dir.clone()));
        let ended = told(&mut desk).await;
        let task = &ended["task"];
        let last = &task["last"];
        assert_eq!(task["running"], false);
        assert_eq!(last["status"], "needs_you", "{last}");
        assert_eq!(
            last["refused"],
            json!([
                "run a command: curl https://example.com/cards",
                "change a hidden file: .webacp/tasks.json",
                "change a file outside the app's folder: /tmp/webacp-task-elsewhere.md",
            ])
        );
        assert_eq!(last["summary"], "12 cards due; list is in data/today.md");
        assert_eq!(last["sessionId"], "fake-session-1");
        assert_eq!(last["seen"], false);
        assert_eq!(
            last["contained"], true,
            "the agent has a way, and it was used"
        );
        assert!(last["ended"].as_u64().unwrap() >= last["at"].as_u64().unwrap());
        // The session was opened with what the agent takes to start contained.
        let new = opened(&device);
        assert_eq!(new["_meta"], fake_unattended());
        assert_eq!(
            (new["cwd"].clone(), new["mcpServers"].clone()),
            (json!(dir), json!([]))
        );
        assert_eq!(
            task["next"].as_u64().unwrap(),
            since + 3_600_000,
            "run by hand: the schedule stays"
        );
        assert!(
            other_app.try_recv().is_err(),
            "another app's page hears nothing"
        );

        // What the agent was let do, and how it was answered.
        assert_eq!(
            std::fs::read_to_string(dir.join("data/today.md")).unwrap(),
            "12 cards"
        );
        assert!(
            !Path::new("/tmp/webacp-task-elsewhere.md").exists()
                && !Path::new("/tmp/webacp-task-fs.md").exists()
        );
        let answers = std::fs::read_to_string(format!("{}.answers", device.log.display())).unwrap();
        assert_eq!(
            answers.lines().collect::<Vec<_>>(),
            [
                "curl https://example.com/cards => no",
                "Write data/today.md => yes",
                "Write .webacp/tasks.json => no",
                "Write /tmp/elsewhere.md => no",
            ],
            "once, never for good"
        );
        assert_eq!(
            load(&dir).len(),
            1,
            "the tasks file is as the device wrote it"
        );

        // What the agent was told: the folder's rules with the app's own,
        // the device's words about the run, then the task's prompt.
        let heard: Value =
            serde_json::from_str(&std::fs::read_to_string(&device.log).unwrap()).unwrap();
        let blocks: Vec<&str> = heard["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b.as_str().unwrap())
            .collect();
        assert_eq!(blocks.len(), 3);
        assert!(
            blocks[0].starts_with("<webacp-context>")
                && blocks[0].contains("AGENTS.md")
                && blocks[0].contains("Cards live in data/cards.md.")
        );
        assert!(
            blocks[1].starts_with("<webacp-task>")
                && blocks[1].contains("\"Daily review\"")
                && blocks[1].contains("is not available or is refused in this run")
        );
        assert_eq!(blocks[2], "Prepare today's review list.");

        // Recorded as a conversation of the app: listed with the task and
        // its title, read back with the task's prompt as what was asked.
        let listed = super::super::list(&dir);
        let [entry] = listed["conversations"].as_array().unwrap().as_slice() else {
            panic!("one conversation: {listed}")
        };
        assert_eq!(
            (
                entry["sessionId"].clone(),
                entry["task"].clone(),
                entry["title"].clone()
            ),
            (
                json!("fake-session-1"),
                json!("daily-review"),
                json!("Daily review")
            )
        );
        assert_eq!(
            (entry["agent"].clone(), entry["cwd"].clone()),
            (json!("fake"), json!(dir))
        );
        let read = super::super::read(&dir, &json!({ "sessionId": "fake-session-1" })).unwrap();
        let entries = read["entries"].as_array().unwrap();
        assert_eq!(entries[0]["from"], "page");
        // What was asked: the device's words about the run, marked as
        // context (not what a person said), then the task's prompt. The
        // folder's rules are not recorded, as in any session.
        assert_eq!(
            entries[0]["msg"]["params"]["prompt"],
            json!([
                { "type": "text", "text": blocks[1], "_meta": { "webacp": { "context": true } } },
                { "type": "text", "text": "Prepare today's review list." },
            ])
        );
        // The agent got the same words without the mark.
        assert_eq!(
            heard["prompt"][1],
            json!({ "type": "text", "text": blocks[1] })
        );
        let record = read.to_string();
        assert_eq!(record.matches("<webacp-task>").count(), 1);
        assert!(!record.contains("<webacp-context>"));
        assert_eq!(
            entry["title"], "Daily review",
            "titled by the task, not by the device's words"
        );
        assert!(record.contains("12 cards due") && record.contains("the network was refused."));
        assert_eq!(
            entries.last().unwrap()["msg"]["result"]["stopReason"],
            "end_turn"
        );

        // One push: to the phone, which is not connected; in its language
        // only where the device supplies the words (here the agent did).
        tokio::time::timeout(Duration::from_secs(10), pushed.recv())
            .await
            .unwrap()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        {
            let sent = device.outbox.sent.lock().unwrap();
            let [request] = sent.as_slice() else {
                panic!("one push, not {}", sent.len())
            };
            assert_eq!(
                request.endpoint,
                "https://updates.push.services.mozilla.com/wpush/v2/phone"
            );
            let header = |name: &str| {
                request
                    .headers
                    .iter()
                    .find(|(n, _)| *n == name)
                    .map(|(_, v)| v.clone())
            };
            assert_eq!(
                header("Topic"),
                Some(crate::push::topic("task:daily-review"))
            );
            let message = phone.read(&request.body);
            let t = message["t"].as_u64().unwrap();
            assert_eq!(
                message,
                json!({ "v": 1, "kind": "task", "origin": "https://a.example", "device": cfg.device, "deviceName": cfg.name,
                    "task": "daily-review", "title": "Daily review", "body": "12 cards due; list is in data/today.md",
                    "status": "needs_you", "sessionId": "fake-session-1", "t": t })
            );
        }
        // The browser that is no longer let in lost its subscription.
        assert_eq!(
            cfg.push
                .test(&cfg.home, &a.name, "key-revoked", &Value::Null, json!({}))
                .await
                .unwrap()["sent"],
            0
        );
        assert_eq!(cfg.tasks.running(), None);
        assert_eq!(
            cfg.running.count(),
            0,
            "its place among the agents is free again"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_run_fails_plainly_and_a_removed_task_stops() {
        let device = device("fail", TasksConfig::default()).await;
        let cfg = &device.cfg;
        let a = app("https://a.example");
        let mut page = cfg.pages.watch(1, &a.name, Some("key-desk"));
        let phone = Browser::new(2);
        cfg.push
            .subscribe(
                &cfg.home,
                &a.name,
                "key-phone",
                &phone.subscription("https://web.push.apple.com/phone"),
            )
            .unwrap();
        let (pushed_tx, mut pushed) = tokio::sync::mpsc::unbounded_channel();
        *device.outbox.told.lock().unwrap() = Some(pushed_tx);
        spawn(cfg.clone());

        // An agent that is not on this computer.
        let mut params = task_params("absent", json!({ "kind": "interval", "minutes": 60 }));
        params["agent"] = json!("nobody");
        handle(cfg, &a, "_webacp/tasks/put", &params).unwrap();
        told(&mut page).await;
        handle(cfg, &a, "_webacp/tasks/run", &json!({ "id": "absent" })).unwrap();
        assert_eq!(told(&mut page).await["task"]["running"], true);
        let last = told(&mut page).await["task"]["last"].clone();
        assert_eq!(
            (last["status"].clone(), last["sessionId"].clone()),
            (json!("failed"), Value::Null)
        );
        assert_eq!(
            last["summary"],
            "The agent \"nobody\" is not installed on this computer."
        );
        tokio::time::timeout(Duration::from_secs(10), pushed.recv())
            .await
            .unwrap()
            .unwrap();
        let message = phone.read(&device.outbox.sent.lock().unwrap()[0].body);
        assert_eq!(
            (
                message["status"].clone(),
                message["body"].clone(),
                message["sessionId"].clone()
            ),
            (
                json!("failed"),
                json!("The agent \"nobody\" is not installed on this computer."),
                Value::Null
            )
        );

        // An agent webacp cannot make ask is not run with nobody there; one
        // with an asking mode runs once it is in it, and not if it cannot be.
        let dir = folder(cfg, &a).unwrap();
        assert_eq!(agent(cfg, &dir, None).unwrap().id, "fake", "nor picked");
        for (name, status, summary) in [
            (
                "silent",
                "failed",
                "silent is not run for scheduled tasks: webacp cannot make it ask before it acts.",
            ),
            (
                "stubborn",
                "failed",
                "The agent failed: stubborn could not be put in the mode that asks before it acts (session/set_mode: no session/set_mode here).",
            ),
            (
                "careful",
                "needs_you",
                "12 cards due; list is in data/today.md",
            ),
        ] {
            let mut params = task_params(name, json!({ "kind": "interval", "minutes": 60 }));
            params["agent"] = json!(name);
            let _ = std::fs::remove_file(&device.log);
            handle(cfg, &a, "_webacp/tasks/put", &params).unwrap();
            told(&mut page).await;
            handle(cfg, &a, "_webacp/tasks/run", &json!({ "id": name })).unwrap();
            assert_eq!(told(&mut page).await["task"]["running"], true);
            let last = told(&mut page).await["task"]["last"].clone();
            assert_eq!(
                (last["status"].as_str(), last["summary"].as_str()),
                (Some(status), Some(summary))
            );
            assert_eq!(
                device.log.exists(),
                name == "careful",
                "{name}: prompted only when it asks"
            );
            // None of these has a way to start contained: the result says so,
            // and so do the device's words to the one that ran.
            assert_eq!(last["contained"], false, "{name}");
            if name == "careful" {
                assert!(opened(&device).get("_meta").is_none());
                let heard = std::fs::read_to_string(&device.log).unwrap();
                assert!(
                    heard.contains("must not do it unasked either")
                        && !heard.contains("is not available")
                );
            }
            tokio::time::timeout(Duration::from_secs(10), pushed.recv())
                .await
                .unwrap()
                .unwrap();
        }
        let mode = std::fs::read_to_string(format!("{}.mode", device.log.display())).unwrap();
        assert_eq!(mode, "careful", "set before the prompt");
        let _ = std::fs::remove_file(&device.log);
        let pushes = device.outbox.sent.lock().unwrap().len();
        assert_eq!(pushes, 4);

        // A run that does not end: removing its task stops it; nothing is
        // kept of it, and the next run can start.
        let mut hang = task_params("hang", json!({ "kind": "interval", "minutes": 60 }));
        hang["prompt"] = json!("HANG");
        handle(cfg, &a, "_webacp/tasks/put", &hang).unwrap();
        told(&mut page).await;
        handle(cfg, &a, "_webacp/tasks/run", &json!({ "id": "hang" })).unwrap();
        assert_eq!(told(&mut page).await["task"]["running"], true);
        // Its agent is up (it has been told the prompt) before the task goes.
        for _ in 0..600 {
            if device.log.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(device.log.exists() && cfg.running.count() == 1);
        assert_eq!(
            handle(cfg, &a, "_webacp/tasks/run", &json!({ "id": "hang" }))
                .unwrap_err()
                .0,
            AGENT_UNAVAILABLE
        );
        assert_eq!(
            handle(cfg, &a, "_webacp/tasks/remove", &json!({ "id": "hang" })).unwrap(),
            json!({ "removed": true })
        );
        assert_eq!(
            told(&mut page).await,
            json!({ "id": "hang", "removed": true })
        );
        for _ in 0..600 {
            if cfg.tasks.running().is_none() && cfg.running.count() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!((cfg.tasks.running(), cfg.running.count()), (None, 0));
        assert!(
            page.try_recv().is_err(),
            "no result for a task that is gone"
        );
        assert_eq!(
            device.outbox.sent.lock().unwrap().len(),
            pushes,
            "and no push"
        );

        // An app revoked while its task runs: the run is stopped, and
        // nothing is kept of it. Asked for again, it does not start.
        let b = app("https://b.example");
        let mut theirs = task_params("theirs", json!({ "kind": "interval", "minutes": 60 }));
        theirs["prompt"] = json!("HANG");
        handle(cfg, &b, "_webacp/tasks/put", &theirs).unwrap();
        let dir_b = folder(cfg, &b).unwrap();
        let idle = |cfg: &Arc<Config>| {
            let state = cfg.tasks.state.lock().unwrap();
            state.queue.is_empty() && state.active.is_none() && cfg.running.count() == 0
        };
        let _ = std::fs::remove_file(&device.log);
        handle(cfg, &b, "_webacp/tasks/run", &json!({ "id": "theirs" })).unwrap();
        for _ in 0..600 {
            if device.log.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(device.log.exists() && cfg.tasks.running() == Some(dir_b.clone()));
        let kept: Vec<Pairing> = cfg
            .home
            .pairings()
            .unwrap()
            .into_iter()
            .filter(|p| p.key != "key-b")
            .collect();
        cfg.home.save_pairings(&kept).unwrap();
        for _ in 0..600 {
            if idle(cfg) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(idle(cfg), "its agent was stopped");
        assert!(load(&dir_b)[0].last.is_none());
        let _ = std::fs::remove_file(&device.log);
        handle(cfg, &b, "_webacp/tasks/run", &json!({ "id": "theirs" })).unwrap();
        for _ in 0..600 {
            if idle(cfg) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(idle(cfg));
        assert!(
            load(&dir_b)[0].last.is_none() && !device.log.exists(),
            "no agent was started for it"
        );
    }

    /// A page as the relay hands it to the device: its channel, what it
    /// sends and what it gets.
    struct PageChannel {
        channel: u32,
        handle: crate::channel::ChannelHandle,
        out: tokio::sync::mpsc::UnboundedReceiver<String>,
        next: u64,
        /// The notifications it got so far.
        notified: Vec<Value>,
    }

    impl PageChannel {
        fn open(cfg: &Arc<Config>, channel: u32, origin: &str, key: &str) -> PageChannel {
            PageChannel::open_as(cfg, channel, origin, key, None)
        }

        /// `account`: it came in as that account's page (and has yet to
        /// show the owner's permission).
        fn open_as(
            cfg: &Arc<Config>,
            channel: u32,
            origin: &str,
            key: &str,
            account: Option<&str>,
        ) -> PageChannel {
            let (tx, out) = tokio::sync::mpsc::unbounded_channel();
            let info = webacp_proto::ChannelInfo {
                channel,
                origin: Some(origin.into()),
                key: Some(key.into()),
                account: account.map(str::to_owned),
            };
            PageChannel {
                channel,
                handle: crate::channel::spawn(cfg.clone(), info, None, tx),
                out,
                next: 0,
                notified: Vec::new(),
            }
        }

        async fn message(&mut self) -> Value {
            let frame = tokio::time::timeout(Duration::from_secs(60), self.out.recv())
                .await
                .expect("a message in time")
                .expect("the channel is open");
            let (channel, payload) = webacp_proto::decode(&frame).unwrap();
            assert_eq!(channel, self.channel);
            serde_json::from_str(payload).unwrap()
        }

        /// A request and its answer (`result`, or `error`).
        async fn ask(&mut self, method: &str, params: Value) -> Value {
            self.next += 1;
            let id = self.next;
            self.handle.send(
                &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
                    .to_string(),
            );
            loop {
                let message = self.message().await;
                if message["id"] == json!(id) {
                    return message;
                }
                self.notified.push(message);
            }
        }

        /// The next notification `method` that `wanted` takes.
        async fn notice(&mut self, method: &str, wanted: impl Fn(&Value) -> bool) -> Value {
            loop {
                let at = self
                    .notified
                    .iter()
                    .position(|m| m["method"] == method && wanted(&m["params"]));
                if let Some(at) = at {
                    return self.notified.remove(at)["params"].clone();
                }
                let message = self.message().await;
                self.notified.push(message);
            }
        }

        /// The next `_webacp/tasks/changed` that `wanted` takes.
        async fn changed(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
            loop {
                let at = self
                    .notified
                    .iter()
                    .position(|m| m["method"] == CHANGED && wanted(&m["params"]));
                if let Some(at) = at {
                    return self.notified.remove(at)["params"].clone();
                }
                let message = self.message().await;
                self.notified.push(message);
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_page_uses_tasks_and_push_over_its_channel() {
        let device = device("channel", TasksConfig::default()).await;
        let cfg = &device.cfg;
        spawn(cfg.clone());
        let mut page = PageChannel::open(cfg, 1, "https://a.example", "key-desk");
        let mut other = PageChannel::open(cfg, 2, "https://b.example", "key-b");
        // A page of the same app that came in as an account and has not
        // been admitted: it gets nothing, asked or not.
        let mut stranger =
            PageChannel::open_as(cfg, 3, "https://a.example", "key-stranger", Some("0xowner"));
        let refused = stranger.ask("_webacp/tasks", json!({})).await;
        assert_eq!(refused["error"]["code"], crate::channel::ACCOUNT_REFUSED);

        let info = page.ask("_webacp/info", json!({})).await;
        assert_eq!(
            info["result"]["features"],
            json!(["terminals", "tasks", "push"])
        );
        assert_eq!(
            other.ask("_webacp/tasks", Value::Null).await["result"]["tasks"],
            json!([])
        );
        let listed = page.ask("_webacp/tasks", json!({})).await;
        assert_eq!(
            listed["result"]["limits"],
            json!({ "tasks": 16, "minInterval": 15 })
        );

        // This browser subscribes; a test message reaches it, and says who sends it.
        let browser = Browser::new(5);
        let endpoint = "https://fcm.googleapis.com/fcm/send/desk";
        let refused = page
            .ask(
                "_webacp/push/subscribe",
                browser.subscription("https://fcm.googleapis.com.evil.example/x"),
            )
            .await;
        assert_eq!(refused["error"]["code"], INVALID_PARAMS);
        let subscribed = page
            .ask("_webacp/push/subscribe", browser.subscription(endpoint))
            .await;
        assert_eq!(subscribed["result"], json!({ "subscribed": true }));
        let tested = page.ask("_webacp/push/test", json!({})).await;
        assert_eq!(tested["result"], json!({ "sent": 1, "failed": [] }));
        {
            let sent = device.outbox.sent.lock().unwrap();
            let message = browser.read(&sent[0].body);
            assert_eq!(
                message,
                json!({ "v": 1, "kind": "test", "origin": "https://a.example", "device": cfg.device,
                        "deviceName": cfg.name, "t": message["t"] })
            );
            assert!(sent[0].headers.iter().all(|(name, _)| *name != "Topic"));
        }
        // Another app's page cannot test or remove it.
        let theirs = other
            .ask("_webacp/push/test", json!({ "endpoint": endpoint }))
            .await;
        assert_eq!(theirs["error"]["code"], INVALID_PARAMS);
        let theirs = other
            .ask("_webacp/push/unsubscribe", json!({ "endpoint": endpoint }))
            .await;
        assert_eq!(theirs["result"], json!({ "removed": false }));

        // A task: refused when not valid, put, run, and the page told each time.
        let bad = page
            .ask(
                "_webacp/tasks/put",
                task_params("daily-review", json!({ "kind": "interval", "minutes": 5 })),
            )
            .await;
        assert_eq!(bad["error"]["code"], INVALID_PARAMS);
        let put = page
            .ask(
                "_webacp/tasks/put",
                task_params("daily-review", json!({ "kind": "interval", "minutes": 60 })),
            )
            .await;
        assert_eq!(put["result"]["task"]["id"], "daily-review");
        assert_eq!(
            page.changed(|p| p["id"] == "daily-review").await["task"],
            put["result"]["task"]
        );
        let unknown = other
            .ask("_webacp/tasks/run", json!({ "id": "daily-review" }))
            .await;
        assert_eq!(
            unknown["error"]["code"], INVALID_PARAMS,
            "not another app's task"
        );
        let started = page
            .ask("_webacp/tasks/run", json!({ "id": "daily-review" }))
            .await;
        assert_eq!(started["result"], json!({ "started": true }));
        let twice = page
            .ask("_webacp/tasks/run", json!({ "id": "daily-review" }))
            .await;
        assert_eq!(twice["error"]["code"], AGENT_UNAVAILABLE);
        page.changed(|p| p["task"]["running"] == true).await;
        let ended = page.changed(|p| !p["task"]["last"].is_null()).await;
        let last = &ended["task"]["last"];
        assert_eq!(
            (last["status"].clone(), ended["task"]["running"].clone()),
            (json!("needs_you"), json!(false))
        );

        assert_eq!(last["contained"], true);
        assert_eq!(opened(&device)["_meta"], fake_unattended());

        // The run is among the app's conversations, with its task.
        let listed = page.ask("_webacp/conversations", json!({})).await;
        let entry = &listed["result"]["conversations"][0];
        assert_eq!(
            (
                entry["sessionId"].clone(),
                entry["task"].clone(),
                entry["title"].clone()
            ),
            (
                last["sessionId"].clone(),
                json!("daily-review"),
                json!("Daily review")
            )
        );
        let read = page
            .ask(
                "_webacp/conversations/read",
                json!({ "sessionId": last["sessionId"] }),
            )
            .await;
        let asked = &read["result"]["entries"][0]["msg"]["params"]["prompt"];
        assert_eq!(asked[0]["_meta"], json!({ "webacp": { "context": true } }));
        assert_eq!(
            asked[1],
            json!({ "type": "text", "text": "Prepare today's review list." })
        );
        assert_eq!(
            other.ask("_webacp/conversations", json!({})).await["result"]["conversations"],
            json!([])
        );

        // Seen, then gone.
        assert_eq!(
            page.ask("_webacp/tasks/seen", json!({})).await["result"],
            json!({})
        );
        let listed = page.ask("_webacp/tasks", json!({})).await;
        assert_eq!(listed["result"]["tasks"][0]["last"]["seen"], true);
        let removed = page
            .ask("_webacp/tasks/remove", json!({ "id": "daily-review" }))
            .await;
        assert_eq!(removed["result"], json!({ "removed": true }));
        assert_eq!(
            page.changed(|p| p["removed"] == true).await,
            json!({ "id": "daily-review", "removed": true })
        );
        let gone = page
            .ask("_webacp/push/unsubscribe", json!({ "endpoint": endpoint }))
            .await;
        assert_eq!(gone["result"], json!({ "removed": true }));

        // The page was here all along: its browser got the test, never a push
        // for the run; the other app's page heard of nothing.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(device.outbox.sent.lock().unwrap().len(), 1);
        other.ask("_webacp/info", json!({})).await;
        assert!(other.notified.is_empty(), "{:?}", other.notified);
        stranger.ask("_webacp/info", json!({})).await;
        assert!(stranger.notified.is_empty(), "{:?}", stranger.notified);

        // A page's own session with the same agent is opened as ever: what
        // starts an unattended run contained is not sent for it.
        let folder = page.ask("_webacp/workspace", json!({})).await["result"]["path"].clone();
        let started = page
            .ask(
                "initialize",
                json!({ "protocolVersion": 1, "clientCapabilities": {}, "_meta": { "webacp": { "agent": "fake" } } }),
            )
            .await;
        assert_eq!(started["result"]["protocolVersion"], 1);
        let session = page
            .ask("session/new", json!({ "cwd": folder, "mcpServers": [] }))
            .await;
        assert_eq!(session["result"]["sessionId"], "fake-session-1");
        let new = opened(&device);
        assert_eq!(new["cwd"], folder);
        assert!(new.get("_meta").is_none(), "{new}");
        assert_eq!(
            page.ask("_webacp/stop", json!({})).await["result"],
            json!({ "stopped": true })
        );

        // A page that left is no longer among the connected ones.
        assert_eq!(
            cfg.pages.browsers("a.example"),
            HashSet::from(["key-desk".to_string()]),
            "the page that was not admitted never counted"
        );
        drop(page);
        for _ in 0..200 {
            if cfg.pages.browsers("a.example").is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(cfg.pages.browsers("a.example").is_empty());
    }

    /// Tasks beside several pages on one agent (`crate::run::Live`): who is
    /// told, what a task's run is not, and whom a push reaches.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_task_runs_beside_pages_that_share_an_agent() {
        let device = device("beside", TasksConfig::default()).await;
        let cfg = &device.cfg;
        spawn(cfg.clone());
        let origin = "https://a.example";
        // The desk's page starts an agent and a session; the phone's page
        // attaches to it; a third page only watches the app's conversations.
        let mut desk = PageChannel::open(cfg, 1, origin, "key-desk");
        let folder = desk.ask("_webacp/workspace", json!({})).await["result"]["path"].clone();
        let started = desk
            .ask(
                "initialize",
                json!({ "protocolVersion": 1, "clientCapabilities": {}, "_meta": { "webacp": { "agent": "paged" } } }),
            )
            .await;
        assert_eq!(started["result"]["protocolVersion"], 1);
        let session = desk
            .ask("session/new", json!({ "cwd": folder, "mcpServers": [] }))
            .await;
        assert_eq!(session["result"]["sessionId"], "fake-session-page");
        let mut phone = PageChannel::open(cfg, 2, origin, "key-phone");
        let attached = phone
            .ask(
                "_webacp/attach",
                json!({ "sessionId": "fake-session-page", "label": "phone" }),
            )
            .await;
        assert_eq!(attached["result"]["terminal"], 2, "{attached}");
        let mut watcher = PageChannel::open(cfg, 3, origin, "key-desk");
        watcher
            .ask("_webacp/conversations", json!({ "watch": true }))
            .await;
        assert_eq!(
            cfg.pages.browsers("a.example"),
            HashSet::from(["key-desk".to_string(), "key-phone".to_string()])
        );
        // Both browsers take pushes.
        let (at_desk, at_phone) = (Browser::new(1), Browser::new(2));
        let endpoint = |name: &str| format!("https://fcm.googleapis.com/fcm/send/{name}");
        for (key, browser, name) in [
            ("key-desk", &at_desk, "desk"),
            ("key-phone", &at_phone, "phone"),
        ] {
            cfg.push
                .subscribe(
                    &cfg.home,
                    "a.example",
                    key,
                    &browser.subscription(&endpoint(name)),
                )
                .unwrap();
        }
        let (pushed_tx, mut pushed) = tokio::sync::mpsc::unbounded_channel();
        *device.outbox.told.lock().unwrap() = Some(pushed_tx);

        // A task that runs on. Each page of the app is told: the one that
        // started the agent, the one attached to it, the one on no agent.
        let mut hang = task_params("hang", json!({ "kind": "interval", "minutes": 60 }));
        hang["prompt"] = json!("HANG");
        desk.ask("_webacp/tasks/put", hang).await;
        desk.ask("_webacp/tasks/run", json!({ "id": "hang" })).await;
        for page in [&mut desk, &mut phone, &mut watcher] {
            page.changed(|p| p["id"] == "hang" && p["task"]["running"] == true)
                .await;
        }
        for _ in 0..600 {
            if device.log.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(device.log.exists(), "the task's agent was prompted");
        // The page that watches the conversations hears of the task's.
        let heard = watcher
            .notice("_webacp/conversations/changed", |p| {
                p["sessions"]
                    .as_array()
                    .is_some_and(|all| all.iter().any(|s| s["sessionId"] == "fake-session-1"))
            })
            .await;
        assert_eq!(
            heard["sessions"],
            json!([{ "sessionId": "fake-session-1", "what": ["prompt"] }])
        );
        // The task's run is the device's own: no page attaches to it (nobody
        // but the device answers it), and it is no page's running or parked
        // agent. It does count among the running agents.
        let refused = watcher
            .ask("_webacp/attach", json!({ "sessionId": "fake-session-1" }))
            .await;
        assert_eq!(refused["error"]["code"], AGENT_UNAVAILABLE, "{refused}");
        // Nor is a voice call made on it: a call is on the agent a page is on.
        let call = json!({ "sessionId": "fake-session-1" });
        let refused = watcher.ask("_webacp/voice/call", call.clone()).await;
        assert_eq!(refused["error"]["code"], AGENT_UNAVAILABLE, "{refused}");
        let refused = desk.ask("_webacp/voice/call", call).await;
        assert_eq!(refused["error"]["code"], INVALID_PARAMS, "{refused}");
        let info = watcher.ask("_webacp/info", json!({})).await["result"].clone();
        assert_eq!(
            (info["running"].clone(), info["parked"].clone()),
            (Value::Null, json!([]))
        );
        assert_eq!(info["limits"]["runningAgents"], 2);
        let nothing = watcher.ask("_webacp/resume", json!({})).await;
        assert_eq!(nothing["error"]["code"], AGENT_UNAVAILABLE);
        assert_eq!(cfg.lot.len(), 0, "nor a parked one");
        let listed = watcher.ask("_webacp/conversations", json!({})).await;
        let entry = &listed["result"]["conversations"][0];
        assert_eq!(
            (entry["sessionId"].clone(), entry["task"].clone()),
            (json!("fake-session-1"), json!("hang")),
            "its conversation is read like any other meanwhile"
        );
        // The page's own agent is attached to as ever.
        let joined = watcher
            .ask(
                "_webacp/attach",
                json!({ "sessionId": "fake-session-page" }),
            )
            .await;
        assert_eq!(joined["result"]["terminal"], 3, "{joined}");
        desk.ask("_webacp/tasks/remove", json!({ "id": "hang" }))
            .await;
        for page in [&mut desk, &mut phone, &mut watcher] {
            page.changed(|p| p["id"] == "hang" && p["removed"] == true)
                .await;
        }
        for _ in 0..600 {
            if cfg.tasks.running().is_none() && cfg.running.count() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!((cfg.tasks.running(), cfg.running.count()), (None, 1));

        // A task that ends: every page is told how; no push, both browsers
        // have a page here; the watcher hears that the conversation went on.
        let _ = std::fs::remove_file(&device.log);
        desk.ask(
            "_webacp/tasks/put",
            task_params("daily-review", json!({ "kind": "interval", "minutes": 60 })),
        )
        .await;
        let run = async |desk: &mut PageChannel| {
            let started = desk
                .ask("_webacp/tasks/run", json!({ "id": "daily-review" }))
                .await;
            assert_eq!(started["result"], json!({ "started": true }), "{started}");
        };
        let ended = |p: &Value| {
            p["id"] == "daily-review"
                && p["task"]["running"] == false
                && !p["task"]["last"].is_null()
        };
        run(&mut desk).await;
        for page in [&mut desk, &mut phone, &mut watcher] {
            let told = page.changed(ended).await;
            assert_eq!(told["task"]["last"]["status"], "needs_you");
        }
        watcher
            .notice("_webacp/conversations/changed", |p| {
                p["sessions"].as_array().is_some_and(|all| {
                    all.iter().any(|s| {
                        s["sessionId"] == "fake-session-1"
                            && s["what"]
                                .as_array()
                                .is_some_and(|what| what.contains(&json!("turn")))
                    })
                })
            })
            .await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(device.outbox.sent.lock().unwrap().is_empty());

        // The person names the task's conversation: the name stays theirs,
        // and it is still the task's conversation.
        let named = watcher
            .ask(
                "_webacp/conversations/rename",
                json!({ "sessionId": "fake-session-1", "title": "Mine" }),
            )
            .await;
        assert_eq!(named["result"]["titleBy"], "person", "{named}");
        let entry_of = async |page: &mut PageChannel| {
            let listed = page.ask("_webacp/conversations", json!({})).await;
            listed["result"]["conversations"][0].clone()
        };
        let entry = entry_of(&mut watcher).await;
        assert_eq!(
            (
                entry["title"].clone(),
                entry["titleBy"].clone(),
                entry["task"].clone()
            ),
            (json!("Mine"), json!("person"), json!("daily-review"))
        );

        // The phone's page leaves the agent and stays connected: it is told
        // of the next run as before, and still gets no push.
        let left = phone.ask("_webacp/stop", json!({})).await;
        assert_eq!(left["result"], json!({ "stopped": true, "ended": false }));
        phone.notified.clear();
        run(&mut desk).await;
        phone.changed(ended).await;
        desk.changed(ended).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(device.outbox.sent.lock().unwrap().is_empty());
        // (The stand-in agent gives every run the same session: the run went
        // into the conversation the person named, and the name stayed.)
        assert_eq!(entry_of(&mut watcher).await["title"], "Mine");

        // The phone's page closes: its browser gets the next result as a push.
        drop(phone);
        for _ in 0..200 {
            if cfg.pages.browsers("a.example").len() == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            cfg.pages.browsers("a.example"),
            HashSet::from(["key-desk".to_string()])
        );
        desk.notified.clear();
        run(&mut desk).await;
        desk.changed(ended).await;
        tokio::time::timeout(Duration::from_secs(10), pushed.recv())
            .await
            .unwrap()
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let sent = device.outbox.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].endpoint, endpoint("phone"));
        assert_eq!(at_phone.read(&sent[0].body)["task"], "daily-review");
    }
}
