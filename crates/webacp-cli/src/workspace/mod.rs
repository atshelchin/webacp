//! App workspaces (`docs/DESIGN.md` §11): one folder per web app, where the
//! agents working for that app keep its data, plus a record of its
//! conversations that does not depend on any one agent.
//!
//! webacp offers no database: agents create and evolve the data with their
//! own tools. webacp only gives each app its folder, tells every agent the
//! rules of the folder (the `webacp` MCP server's instructions, and an
//! `AGENTS.md` the agents keep up to date), records the conversations held
//! there, and packs the folder up to move it to another computer.
//!
//! ```text
//! ~/webacp-apps/notes.example.com/
//!   AGENTS.md  CLAUDE.md  data/  files/  migrations/
//!   .webacp/app.json  .webacp/conversations/<session>.jsonl  index.json
//! ```

use std::io::Write as _;
use std::path::{Path, PathBuf};

use anyhow::{Context as _, bail};
use serde_json::{Value, json};

use crate::device::home::{Home, now_ms};

pub mod api;
pub mod app;
pub mod handoff;
pub mod memory;
pub mod record;
pub mod tasks;

pub use record::{Recorder, list, read, rename};

/// Bounded per-folder locks. Keep record appends independent of workspace
/// writes, which may be waiting on a cross-process directory lock. Never
/// nest locks from the same table: unrelated folders can share a slot.
struct FolderLocks([std::sync::Mutex<()>; 64]);

impl FolderLocks {
    const fn new() -> Self {
        Self([const { std::sync::Mutex::new(()) }; 64])
    }

    fn lock(&self, dir: &Path) -> std::sync::MutexGuard<'_, ()> {
        use std::hash::{DefaultHasher, Hash as _, Hasher as _};
        let mut hash = DefaultHasher::new();
        dir.hash(&mut hash);
        self.0[hash.finish() as usize % self.0.len()]
            .lock()
            .unwrap_or_else(|err| err.into_inner())
    }
}

/// Where the app folders go unless `apps_dir` says otherwise.
pub fn default_apps_dir() -> Option<PathBuf> {
    crate::device::home::home_dir().map(|home| home.join("webacp-apps"))
}

pub fn apps_dir(home: &Home) -> anyhow::Result<PathBuf> {
    match home.config()?.apps_dir {
        Some(dir) => Ok(dir),
        None => default_apps_dir()
            .context("no home folder for the app folders: set `apps_dir` in config.toml"),
    }
}

/// The folder name of an app: from its origin (`https://notes.example.com`
/// → `notes.example.com`, `http://localhost:5173` → `http-localhost-5173`),
/// or `program-<name>` for an app's server, which has no origin.
pub fn dir_name(origin: Option<&str>, program: &str) -> Option<String> {
    let name = match origin {
        Some(origin) => {
            let (scheme, rest) = origin.split_once("://")?;
            let host = rest.split(['/', '?', '#']).next()?.replace(':', "-");
            match scheme {
                "https" => host,
                other => format!("{other}-{host}"),
            }
        }
        None => format!("program-{program}"),
    };
    let name: String = name
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let name = name.trim_matches(['-', '.']).to_string();
    (!name.is_empty() && name != "program").then_some(name)
}

/// A browser (or program) key this device lets in now, and the app it is
/// let in for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Trusted {
    /// The app's folder name.
    pub app: String,
    pub origin: Option<String>,
    /// The origin, or the name a program paired with.
    pub label: String,
    pub key: String,
}

/// Every key this device lets in now: the pairings, and the browsers the
/// owner's account signed in from (not expired, not revoked). What the
/// device does for an app when no page is connected (scheduled tasks,
/// pushes) it does only for these: a revoked app gets nothing more.
pub fn trusted(home: &Home) -> anyhow::Result<Vec<Trusted>> {
    let mut out = Vec::new();
    for pairing in home.pairings()? {
        if let Some(app) = dir_name(pairing.origin.as_deref(), &pairing.name) {
            out.push(Trusted {
                app,
                label: pairing.origin.clone().unwrap_or(pairing.name),
                origin: pairing.origin,
                key: pairing.key,
            });
        }
    }
    if let Some(owner) = home.owner()? {
        let now = now_ms();
        let revoked = home.revoked()?;
        for grant in home.grants()? {
            if grant.owner != owner.owner || grant.expires <= now || revoked.refuses(&grant, now) {
                continue;
            }
            if let Some(app) = dir_name(Some(&grant.origin), "") {
                out.push(Trusted {
                    app,
                    label: grant.origin.clone(),
                    origin: Some(grant.origin),
                    key: grant.key,
                });
            }
        }
    }
    Ok(out)
}

/// `which` as typed on the command line: a folder name or an origin.
pub fn dir_name_of(which: &str) -> Option<String> {
    if which.contains("://") {
        dir_name(Some(which), "")
    } else {
        dir_name(None, which).map(|_| which.to_string())
    }
}

/// Make the app's folder if it is not there yet (skeleton only: the agents
/// add the rest). `(folder, created)`; the folder is resolved.
pub fn ensure(
    apps: &Path,
    name: &str,
    origin: Option<&str>,
    label: &str,
) -> std::io::Result<(PathBuf, bool)> {
    let dir = apps.join(name);
    let created = !dir.join(".webacp").is_dir();
    if created {
        std::fs::create_dir_all(dir.join(".webacp/conversations"))?;
        for sub in ["api", "data", "files", "migrations"] {
            std::fs::create_dir_all(dir.join(sub))?;
        }
        write_new(&dir.join("AGENTS.md"), &agents_md(origin, label))?;
        // Claude Code reads CLAUDE.md, and follows `@` imports.
        write_new(&dir.join("CLAUDE.md"), "@AGENTS.md\n")?;
        let app = json!({ "origin": origin, "name": label, "created": now_ms() });
        std::fs::write(
            dir.join(".webacp/app.json"),
            serde_json::to_string_pretty(&app)?,
        )?;
    }
    std::fs::create_dir_all(dir.join("api"))?;
    // Folders made before the memory, and imported ones, get it too.
    ensure_memory(&dir, origin, label)?;
    Ok((dir.canonicalize()?, created))
}

/// The memory's skeleton (`memory/INDEX.md`, `memory/person.md`), where
/// missing.
pub fn ensure_memory(dir: &Path, origin: Option<&str>, label: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir.join("memory"))?;
    let whose = match origin {
        Some(origin) => format!("the web app at {origin}"),
        None if !label.is_empty() => format!("the program \"{label}\""),
        None => "this app".to_string(),
    };
    write_new(
        &dir.join("memory/INDEX.md"),
        &format!(
            "# Memory of {whose}\n\n\
             What its conversations taught, for every agent that works here. One line per file: `- [Title](file.md): what it holds`.\n\n\
             - [The person](person.md): where they are heading, what they are learning, where they get stuck; their preferences, dated\n"
        ),
    )?;
    write_new(
        &dir.join("memory/person.md"),
        "# The person\n\n\
         What happened, not labels; preferences dated, since they change. This is here to help them go further, not to hold them where they are.\n\n\
         ## Aiming for\n\n## Learning\n\n## Stuck on, and what got them past it\n\n## Open questions\n\n## Next steps they could take\n\n## Preferences (dated)\n",
    )
}

/// Write `text` unless the file is there already (an imported folder, or
/// one the person made).
fn write_new(path: &Path, text: &str) -> std::io::Result<()> {
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(mut file) => file.write_all(text.as_bytes()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e),
    }
}

fn agents_md(origin: Option<&str>, label: &str) -> String {
    let whose = match origin {
        Some(origin) => format!("the web app at {origin}"),
        None => format!("the program \"{label}\""),
    };
    format!(
        "# Data of {whose}\n\
         \n\
         This folder belongs to {whose}. The agents working for it keep its data here.\n\
         Read this file before you touch the data, and keep it up to date when you change anything it describes:\n\
         the next agent (maybe another one, on another computer) knows only what is written here.\n\
         \n\
         ## Layout\n\
         \n\
         - `api/`: zero-dependency Bun TypeScript endpoints (`api/<route>.ts`) for token-free UI queries and writes against `data/` (none yet)\n\
         - `data/`: databases (none yet)\n\
         - `files/`: files the app keeps (none yet)\n\
         - `migrations/`: one numbered script per change of a schema or layout (none yet)\n\
         - `memory/`: what conversations taught (INDEX.md lists it; person.md is about the person)\n\
         - `.webacp/conversations/`: past conversations, recorded by webacp; read them, do not edit them\n\
         \n\
         ## Data\n\
         \n\
         (For each database, table and kind of file: what it holds, what its fields mean, how the app uses it.)\n\
         \n\
         ## Conventions\n\
         \n\
         - Paths are relative to this folder: it may move to another computer.\n\
         - SQLite: WAL mode (`PRAGMA journal_mode=WAL`), short transactions; several agents may work here at once.\n\
         \n\
         ## Changes\n\
         \n\
         (One line per change: date, what changed, the migration script.)\n"
    )
}

/// What the device tells an agent whose session works elsewhere (in a
/// project folder, `cwd`) for an app that has a data folder: the app's data
/// goes there, not into the project folder.
pub fn instructions_elsewhere(dir: &Path, cwd: &Path, origin: Option<&str>, label: &str) -> String {
    let whose = match origin {
        Some(origin) => format!("The web app at {origin}"),
        None => format!("The program \"{label}\""),
    };
    let also = "The app's memory (memory/) is in that folder too.";
    format!(
        "{whose} keeps its own data in its data folder: {dir}. This session works in {cwd}, which holds the person's \
         project files, not the app's data. When the person asks you to keep something for the app (a record, an entry, a \
         setting, anything the app should remember), store it in the data folder, never in {cwd}: read its AGENTS.md first; \
         databases go in data/ (SQLite: WAL mode, short transactions; other agents may use them too), files in files/; describe \
         what you add in its AGENTS.md; use its full path, and cd into it in shell commands. Not in your own memory or notes \
         either: other agents, and this app, read only the data folder. Only if the person tells you to keep it somewhere \
         else, do that. {also}",
        dir = dir.display(),
        cwd = cwd.display()
    )
}

/// What the device tells every agent whose session is in an app folder
/// (the start of the `webacp` MCP server's instructions).
pub fn instructions(dir: &Path, origin: Option<&str>, label: &str) -> String {
    let whose = match origin {
        Some(origin) => format!("the web app at {origin}"),
        None => format!("the program \"{label}\""),
    };
    let home = format!(
        "This session works in the data folder of {whose}: {dir}. Its rules:\n\
         - Read AGENTS.md there before reading or changing any data. It says what is stored where and what it means.\n\
         - Create what the app needs, when it needs it: databases in data/ (SQLite: WAL mode, short transactions; \
         other agents may work here at the same time), files in files/, and zero-NPM-dependency Bun TypeScript \
         endpoints in api/<route>.ts (with `bun:sqlite` via `ctx.db()`) so interactive UI widgets can read/write app data directly without LLM turns. The app's records belong here, not in your own \
         memory or notes: other agents read only this folder.\n\
         - Before you change a schema or the layout, write a numbered script in migrations/; then update AGENTS.md \
         (the Data section, and a line under Changes). Another agent, perhaps on another computer, relies on it.\n\
         - Use paths relative to this folder in everything you write: the folder may move to another computer. In shell \
         commands, cd into this folder first or use its full path: your process may have started elsewhere.\n\
         - The app's memory is in memory/: INDEX.md lists it, person.md is about the person. Read it before you start. \
         When you learn something worth keeping (what the person is aiming for, a decision and why, a fact of the domain, \
         work left open), write it there as you go; webacp also goes over each conversation afterwards.\n",
        dir = dir.display()
    );
    match app::setup(dir) {
        // The app brings its own way of working.
        Some(setup) if setup.rules.is_empty() => format!("{home}{CONVERSATIONS}"),
        Some(setup) => format!(
            "{home}{CONVERSATIONS}\n\nThe app's own rules for this folder:\n{}",
            setup.rules
        ),
        // It did not set up: the folder's own rules only (the goal loop is the demo's since 0.8).
        None => format!("{home}{CONVERSATIONS}"),
    }
}

const CONVERSATIONS: &str = "- Earlier conversations of this app are in .webacp/conversations/ (index.json lists them; each .jsonl holds \
     ACP messages). Read them when the person refers to something said before.";

/// Size of a folder in bytes (not following links).
pub fn size(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// `webacp export <app> [-o file]`: pack the app's folder.
pub fn export(home: &Home, which: &str, out: Option<PathBuf>) -> anyhow::Result<()> {
    let apps = apps_dir(home)?;
    let name = dir_name_of(which)
        .with_context(|| format!("{which:?} is not an origin or an app folder name"))?;
    let dir = apps.join(&name);
    anyhow::ensure!(
        dir.is_dir(),
        "no folder for {which} in {} (see `webacp apps`)",
        apps.display()
    );
    if let Some(state) = crate::device::status::read(home) {
        let origin = read_app(&dir).and_then(|app| app["origin"].as_str().map(str::to_owned));
        let busy = state["channels"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|ch| {
                ch["agent"].is_string()
                    && ch["origin"].as_str().is_some_and(|o| {
                        dir_name(Some(o), "").as_deref() == Some(name.as_str())
                            || Some(o) == origin.as_deref()
                    })
            });
        let here =
            |d: &str| Path::new(d) == dir || dir.canonicalize().is_ok_and(|c| Path::new(d) == c);
        let remembering = state["memory"]["updating"].as_str().is_some_and(here);
        let scheduled = state["tasks"]["running"].as_str().is_some_and(here);
        anyhow::ensure!(
            !busy && !remembering && !scheduled,
            "an agent is working in {} now; export when it is done (a database could be half written)",
            dir.display()
        );
    }
    let date = crate::ui::date(now_ms());
    let out = out.unwrap_or_else(|| PathBuf::from(format!("{name}-{date}.tar.gz")));
    let status = std::process::Command::new("tar")
        .arg("-czf")
        .arg(&out)
        .arg("-C")
        .arg(&apps)
        .arg(&name)
        .status()
        .context("running tar")?;
    anyhow::ensure!(status.success(), "tar failed ({status})");
    let p = crate::ui::Paint::err();
    eprintln!(
        "  {} Packed {} into {} ({}).",
        p.green("✓"),
        crate::ui::tilde(&dir),
        out.display(),
        human_size(std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0))
    );
    eprintln!(
        "    {}",
        p.dim("On the other computer: `webacp import <file>`, then pair the app again.")
    );
    Ok(())
}

/// `webacp import <file> [--replace]`: unpack an exported app folder into
/// `apps_dir`, under the name its origin gives.
pub fn import(home: &Home, file: &Path, replace: bool) -> anyhow::Result<()> {
    let apps = apps_dir(home)?;
    std::fs::create_dir_all(&apps).with_context(|| format!("creating {}", apps.display()))?;
    let temp = apps.join(format!(".import-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&temp);
    std::fs::create_dir_all(&temp)?;
    let outcome = (|| {
        let status = std::process::Command::new("tar")
            .arg("-xzf")
            .arg(file)
            .arg("-C")
            .arg(&temp)
            .status()
            .context("running tar")?;
        anyhow::ensure!(
            status.success(),
            "tar could not unpack {} ({status})",
            file.display()
        );
        let tops: Vec<PathBuf> = std::fs::read_dir(&temp)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .collect();
        let [top] = tops.as_slice() else {
            bail!(
                "{} does not hold one app folder (made by `webacp export`?)",
                file.display()
            )
        };
        let app = read_app(top).with_context(|| {
            format!(
                "{} has no .webacp/app.json (made by `webacp export`?)",
                file.display()
            )
        })?;
        let origin = app["origin"].as_str();
        let label = app["name"].as_str().unwrap_or_default();
        let name = dir_name(origin, label)
            .context("the app's origin in .webacp/app.json is not usable")?;
        let target = apps.join(&name);
        if target.exists() {
            anyhow::ensure!(
                replace,
                "{} exists; add --replace to put the imported one in its place (the old one is kept beside it)",
                target.display()
            );
            let kept = apps.join(format!(".{name}.before-import-{}", now_ms()));
            std::fs::rename(&target, &kept)?;
            eprintln!(
                "    {}",
                crate::ui::Paint::err().dim(&format!("The old folder is now {}.", kept.display()))
            );
        }
        std::fs::rename(top, &target)?;
        Ok((
            target,
            origin
                .map(str::to_owned)
                .unwrap_or_else(|| format!("program {label}")),
        ))
    })();
    let _ = std::fs::remove_dir_all(&temp);
    let (target, who) = outcome?;
    let p = crate::ui::Paint::err();
    eprintln!(
        "  {} Imported {who} into {}.",
        p.green("✓"),
        crate::ui::tilde(&target)
    );
    eprintln!("    {}", p.dim("Pair the app with this computer (it shows a code or a QR code); it finds its data here."));
    Ok(())
}

fn read_app(dir: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(dir.join(".webacp/app.json")).ok()?).ok()
}

pub fn human_size(bytes: u64) -> String {
    match bytes {
        b if b >= 1_000_000_000 => format!("{:.1} GB", b as f64 / 1e9),
        b if b >= 1_000_000 => format!("{:.1} MB", b as f64 / 1e6),
        b if b >= 1_000 => format!("{} KB", b / 1_000),
        b => format!("{b} B"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_elsewhere_is_told_where_the_app_data_goes() {
        let text = instructions_elsewhere(
            Path::new("/h/webacp-apps/a.example"),
            Path::new("/code/site"),
            Some("https://a.example"),
            "",
        );
        assert!(
            text.contains("/h/webacp-apps/a.example")
                && text.contains("never in /code/site")
                && text.contains("AGENTS.md")
        );
        assert!(text.starts_with("The web app at https://a.example"));
    }

    #[test]
    fn folder_names() {
        assert_eq!(
            dir_name(Some("https://notes.example.com"), "").as_deref(),
            Some("notes.example.com")
        );
        assert_eq!(
            dir_name(Some("https://Notes.Example.com:8443"), "").as_deref(),
            Some("notes.example.com-8443")
        );
        assert_eq!(
            dir_name(Some("http://localhost:5173"), "").as_deref(),
            Some("http-localhost-5173")
        );
        assert_eq!(dir_name(None, "My Bot").as_deref(), Some("program-my-bot"));
        assert_eq!(
            dir_name(None, "../../etc").as_deref(),
            Some("program-..-..-etc")
        );
        assert!(!dir_name(None, "../../etc").unwrap().contains('/'));
        assert_eq!(dir_name(None, ""), None);
        assert_eq!(dir_name(Some("not an origin"), ""), None);
        assert_eq!(
            dir_name_of("https://a.example").as_deref(),
            Some("a.example")
        );
        assert_eq!(dir_name_of("a.example").as_deref(), Some("a.example"));
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webacp-ws-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn only_keys_let_in_now_are_trusted() {
        use crate::device::account::{Grant, Owner, Revoked};
        let home = Home::at(temp("trusted"));
        assert!(trusted(&home).unwrap().is_empty());
        home.save_pairings(&[
            crate::device::home::Pairing {
                key: "paired".into(),
                origin: Some("https://a.example".into()),
                name: "A".into(),
                created: 1,
                encrypted: false,
            },
            crate::device::home::Pairing {
                key: "program".into(),
                origin: None,
                name: "My Bot".into(),
                created: 1,
                encrypted: false,
            },
        ])
        .unwrap();
        let now = now_ms();
        let grant = |key: &str, owner: &str, issued: u64, expires: u64| Grant {
            key: key.into(),
            origin: "https://b.example".into(),
            owner: owner.into(),
            issued,
            expires,
            label: String::new(),
            kind: Default::default(),
            name: String::new(),
            first_used: issued,
            last_used: issued,
        };
        home.save_grants(&[
            grant("live", "0xowner", now - 5000, now + 60_000),
            grant("expired", "0xowner", now - 9000, now - 1),
            grant("anothers", "0xother", now - 5000, now + 60_000),
            grant("early", "0xowner", now - 50_000, now + 60_000),
            grant("revoked", "0xowner", now - 5000, now + 60_000),
        ])
        .unwrap();
        // Nobody owns this computer: no account's browser is let in.
        let keys = |home: &Home| -> Vec<String> {
            trusted(home).unwrap().into_iter().map(|t| t.key).collect()
        };
        assert_eq!(keys(&home), ["paired", "program"]);
        home.save_owner(Some(&Owner {
            owner: "0xowner".into(),
            since: 1,
            sub3: "https://sub3.dev".into(),
            token: None,
        }))
        .unwrap();
        home.save_revoked(&Revoked {
            keys: [("revoked".to_string(), now + 60_000)].into(),
            before: now - 20_000,
        })
        .unwrap();
        let all = trusted(&home).unwrap();
        assert_eq!(
            all.iter().map(|t| t.key.as_str()).collect::<Vec<_>>(),
            ["paired", "program", "live"]
        );
        assert_eq!(
            all.iter().map(|t| t.app.as_str()).collect::<Vec<_>>(),
            ["a.example", "program-my-bot", "b.example"]
        );
        assert_eq!(all[1].label, "My Bot");
        // What cannot be read is an error, not "nobody": the caller waits.
        std::fs::write(home.dir().join("pairings.json"), "{").unwrap();
        assert!(trusted(&home).is_err());
        std::fs::remove_dir_all(home.dir()).unwrap();
    }

    #[test]
    fn a_new_folder_has_its_skeleton_and_keeps_what_is_there() {
        let apps = temp("ensure");
        let (dir, created) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
        assert!(created);
        assert!(
            dir.join("AGENTS.md").is_file()
                && dir.join("api").is_dir()
                && dir.join("data").is_dir()
                && dir.join(".webacp/app.json").is_file()
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap(),
            "@AGENTS.md\n"
        );
        std::fs::write(dir.join("AGENTS.md"), "mine").unwrap();
        let (_, again) = ensure(&apps, "a.example", Some("https://a.example"), "A").unwrap();
        assert!(!again);
        assert_eq!(
            std::fs::read_to_string(dir.join("AGENTS.md")).unwrap(),
            "mine"
        );
        std::fs::remove_dir_all(&apps).unwrap();
    }
}
