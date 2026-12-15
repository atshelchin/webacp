//! What an app puts into and looks at in its own folder (`docs/PROTOCOL.md`
//! §3.11):
//!
//! - `_webacp/workspace/setup`: the app's rules, told to every agent that
//!   works in the folder; files to start from; and what the upkeep after a
//!   conversation does besides the memory. webacp carries them and does not
//!   read them for meaning, so they hold for any agent.
//! - `_webacp/workspace/files`: what is in the folder, for the page to show
//!   (`_webacp/file/read` reads one).
//!
//! An app that has set up brings its own way of working: the device's
//! built-in goal loop (`docs/DESIGN.md` §12) is left out for it.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const FILE: &str = ".webacp/setup.json";
const MAX_RULES: usize = 16_000;
const MAX_PROMPT: usize = 8_000;
const MAX_FILES: usize = 64;
const MAX_FILE_BYTES: usize = 200_000;
const MAX_WRITABLE: usize = 8;
const MAX_READ_ONLY: usize = 32;
const MAX_LIST: usize = 1000;
/// The folder's own layout: the upkeep never changes these, whatever an app
/// asks.
const DATA: [&str; 3] = ["data", "files", "migrations"];

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Setup {
    #[serde(default)]
    pub rules: String,
    #[serde(default)]
    pub upkeep: Upkeep,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Upkeep {
    /// What to do after a conversation, besides the memory.
    pub prompt: String,
    /// Top folders the upkeep may change besides `memory/`.
    pub writable: Vec<String>,
    /// Files in them that it still may not change.
    pub read_only: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Request {
    rules: String,
    upkeep: Upkeep,
    files: Vec<NewFile>,
}

#[derive(Debug, Deserialize)]
struct NewFile {
    path: String,
    content: String,
}

/// What the app set up in `dir`, if it did.
pub fn setup(dir: &Path) -> Option<Setup> {
    let mut setup: Setup =
        serde_json::from_str(&std::fs::read_to_string(dir.join(FILE)).ok()?).ok()?;
    // An agent can edit this file: it still cannot widen the upkeep to data.
    setup.upkeep.writable.retain(|name| top_folder(name));
    Some(setup)
}

/// Set up the app's folder `dir` (resolved) from `{rules?, upkeep?, files?}`:
/// rules and upkeep replace what was set before; a file is written only where
/// there is none (the person and the agents may have changed it since). The
/// files written.
pub fn apply(dir: &Path, params: &Value) -> Result<Vec<String>, String> {
    let request: Request = match params {
        Value::Null => Request::default(),
        params => serde_json::from_value(params.clone()).map_err(|e| e.to_string())?,
    };
    let Request {
        rules,
        upkeep,
        files,
    } = request;
    // Everything is checked before anything is written.
    if rules.chars().count() > MAX_RULES {
        return Err(format!("`rules`: at most {MAX_RULES} characters"));
    }
    if upkeep.prompt.chars().count() > MAX_PROMPT {
        return Err(format!("`upkeep.prompt`: at most {MAX_PROMPT} characters"));
    }
    if upkeep.writable.len() > MAX_WRITABLE
        || upkeep.read_only.len() > MAX_READ_ONLY
        || files.len() > MAX_FILES
    {
        return Err(format!(
            "at most {MAX_WRITABLE} writable folders, {MAX_READ_ONLY} read-only files and {MAX_FILES} files"
        ));
    }
    if let Some(name) = upkeep.writable.iter().find(|name| !top_folder(name)) {
        return Err(format!(
            "`upkeep.writable` {name:?}: one folder name, not data/, files/ or migrations/"
        ));
    }
    for path in &upkeep.read_only {
        plain(path)?;
    }
    let files = files
        .into_iter()
        .map(|file| {
            if file.content.len() > MAX_FILE_BYTES {
                return Err(format!(
                    "{:?}: at most {} KB",
                    file.path,
                    MAX_FILE_BYTES / 1000
                ));
            }
            Ok((plain(&file.path)?, file))
        })
        .collect::<Result<Vec<_>, String>>()?;

    let mut written = Vec::new();
    for (path, file) in files {
        if create(dir, &path, &file.content)
            .map_err(|e| format!("cannot write {:?}: {e}", file.path))?
        {
            written.push(file.path);
        }
    }
    save(dir, &Setup { rules, upkeep }).map_err(|e| format!("cannot keep the setup: {e}"))?;
    Ok(written)
}

/// `{path?}` → `{path, entries, truncated}`: one folder inside the app's
/// folder `dir` (resolved). Hidden entries and links are left out.
pub fn files(dir: &Path, params: &Value) -> Result<Value, String> {
    let relative = params.get("path").and_then(Value::as_str).unwrap_or("");
    let relative = if relative.is_empty() {
        PathBuf::new()
    } else {
        plain(relative)?
    };
    // Where it leads, not hidden there either (`crate::paths`).
    let allow = crate::paths::Allow {
        hidden: false,
        up: false,
        missing: false,
    };
    let at = crate::paths::inside(dir, &dir.join(&relative), allow).map_err(|_| {
        if dir.join(&relative).exists() {
            format!("{} is not inside the app's folder", relative.display())
        } else {
            format!("{}: no such folder", relative.display())
        }
    })?;
    let mut entries: Vec<(String, std::fs::Metadata)> = std::fs::read_dir(&at)
        .map_err(|e| format!("cannot list {}: {e}", relative.display()))?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            // The entry's own metadata: a link is neither a file nor a folder.
            let meta = entry.metadata().ok()?;
            (!name.starts_with('.') && (meta.is_file() || meta.is_dir())).then_some((name, meta))
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let truncated = entries.len() > MAX_LIST;
    entries.truncate(MAX_LIST);
    let entries: Vec<Value> = entries
        .into_iter()
        .map(|(name, meta)| {
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64);
            json!({
                "name": name,
                "path": at.join(&name),
                "folder": meta.is_dir(),
                "size": meta.is_file().then_some(meta.len()),
                "modified": modified,
            })
        })
        .collect();
    Ok(json!({ "path": at, "entries": entries, "truncated": truncated }))
}

/// A path an app may name inside its folder: relative, `/` between plain
/// names, nothing hidden (`.webacp/` is the device's) and no `..`.
fn plain(path: &str) -> Result<PathBuf, String> {
    let refuse =
        || format!("{path:?}: give a path inside the app's folder, without `..` or hidden names");
    if path.len() > 300 || path.contains(['\\', ':', '\0']) {
        return Err(refuse());
    }
    let mut out = PathBuf::new();
    for part in path.split('/') {
        // Windows drops a trailing dot or space: `data.` would be `data`.
        if part.is_empty() || part.starts_with('.') || part.ends_with(['.', ' ']) {
            return Err(refuse());
        }
        out.push(part);
    }
    Ok(out)
}

/// One folder name the upkeep may be given. `Data` is `data` on macOS and
/// Windows, so case does not matter.
fn top_folder(name: &str) -> bool {
    !name.contains('/') && plain(name).is_ok() && !DATA.iter().any(|d| d.eq_ignore_ascii_case(name))
}

/// Write a new file under `dir`, never through a link. `false`: it is there
/// already.
fn create(dir: &Path, relative: &Path, content: &str) -> std::io::Result<bool> {
    use std::io::ErrorKind::AlreadyExists;
    parents(dir, relative)?;
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(relative))
    {
        Ok(mut file) => file.write_all(content.as_bytes()).map(|()| true),
        Err(e) if e.kind() == AlreadyExists => Ok(false),
        Err(e) => Err(e),
    }
}

/// The folders of `relative` under `dir`, made where missing; never through
/// a link.
fn parents(dir: &Path, relative: &Path) -> std::io::Result<()> {
    use std::io::ErrorKind::{AlreadyExists, NotFound};
    let mut at = dir.to_path_buf();
    for part in relative.parent().into_iter().flat_map(Path::components) {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(std::io::Error::other("a part of the path is not a folder")),
            Err(e) if e.kind() == NotFound => match std::fs::create_dir(&at) {
                Err(e) if e.kind() != AlreadyExists => return Err(e),
                _ => {}
            },
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// `_webacp/workspace/write {path, content}` → `{path, bytes}`: the app
/// writes a text file of its own folder, new or over one that is there (its
/// pages keep their own documents: an answer on a proposal, a note). Not in
/// data/, files/ or migrations/ (the agents' and webacp's), nothing hidden,
/// never through a link, at most `MAX_FILE_BYTES`; the file is replaced
/// whole or not at all.
pub fn write(dir: &Path, params: &Value) -> Result<Value, String> {
    let path = params
        .get("path")
        .and_then(Value::as_str)
        .ok_or("`path` is required")?;
    let content = params
        .get("content")
        .and_then(Value::as_str)
        .ok_or("`content` is the file's text")?;
    if content.len() > MAX_FILE_BYTES {
        return Err(format!("{path:?}: at most {} KB", MAX_FILE_BYTES / 1000));
    }
    let relative = plain(path)?;
    let first = relative
        .components()
        .next()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .unwrap_or_default();
    if relative.components().count() > 1 && !top_folder(&first) {
        return Err(format!("{path:?}: not in data/, files/ or migrations/"));
    }
    parents(dir, &relative).map_err(|e| format!("cannot write {path:?}: {e}"))?;
    let target = dir.join(&relative);
    if let Ok(meta) = std::fs::symlink_metadata(&target)
        && !meta.is_file()
    {
        return Err(format!("{path:?} is not a file"));
    }
    let name = target
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let temp = target.with_file_name(format!(".{name}.webacp-{}", std::process::id()));
    std::fs::write(&temp, content)
        .and_then(|()| std::fs::rename(&temp, &target))
        .map_err(|e| {
            let _ = std::fs::remove_file(&temp);
            format!("cannot write {path:?}: {e}")
        })?;
    Ok(serde_json::json!({ "path": path, "bytes": content.len() }))
}

/// Keep the setup, whole or not at all (two tabs may set up at once).
fn save(dir: &Path, setup: &Setup) -> std::io::Result<()> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let part = dir.join(format!(
        "{FILE}.{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&part, serde_json::to_string_pretty(setup)?)?;
    std::fs::rename(&part, dir.join(FILE))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_app_writes_its_own_files() {
        let dir = std::env::temp_dir().join(format!("webacp-app-write-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let w = |path: &str, content: &str| {
            write(
                &dir,
                &serde_json::json!({ "path": path, "content": content }),
            )
        };
        assert!(w("proposals/relax-r2.md", "# Relax\nStatus: open\n").is_ok());
        assert!(w("proposals/relax-r2.md", "# Relax\nStatus: approved\n").is_ok());
        assert_eq!(
            std::fs::read_to_string(dir.join("proposals/relax-r2.md")).unwrap(),
            "# Relax\nStatus: approved\n"
        );
        assert!(w("notes.md", "a note").is_ok());
        for bad in [
            "data/app.db",
            "Data/x",
            "files/a.txt",
            "migrations/1.sql",
            ".webacp/setup.json",
            "../out.md",
            "a/.hidden",
            "/etc/x",
        ] {
            assert!(w(bad, "x").is_err(), "{bad}");
        }
        assert!(w("big.md", &"x".repeat(MAX_FILE_BYTES + 1)).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(std::env::temp_dir(), dir.join("out")).unwrap();
            assert!(w("out/escape.md", "x").is_err(), "never through a link");
            std::os::unix::fs::symlink(dir.join("notes.md"), dir.join("link.md")).unwrap();
            assert!(w("link.md", "x").is_err(), "nor over one");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webacp-app-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".webacp")).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn an_app_brings_rules_and_files_that_are_not_written_over() {
        let dir = folder("setup");
        assert_eq!(setup(&dir), None);
        let params = json!({
            "rules": "Keep a reading list.",
            "upkeep": { "prompt": "Update lists/.", "writable": ["lists"], "readOnly": ["lists/README.md"] },
            "files": [{ "path": "lists/README.md", "content": "v1" }],
        });
        assert_eq!(apply(&dir, &params).unwrap(), ["lists/README.md"]);
        std::fs::write(dir.join("lists/README.md"), "changed by the person").unwrap();
        assert!(apply(&dir, &params).unwrap().is_empty());
        assert_eq!(
            std::fs::read_to_string(dir.join("lists/README.md")).unwrap(),
            "changed by the person"
        );
        let kept = setup(&dir).unwrap();
        assert_eq!(
            (kept.rules.as_str(), kept.upkeep.writable.as_slice()),
            ("Keep a reading list.", ["lists".to_string()].as_slice())
        );
        assert_eq!(kept.upkeep.read_only, ["lists/README.md"]);
        // Declared whole each time: what is left out is gone.
        apply(&dir, &Value::Null).unwrap();
        assert_eq!(setup(&dir), Some(Setup::default()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_app_cannot_write_outside_its_folder_or_into_the_data() {
        let dir = folder("refuse");
        for path in [
            "../x",
            "/etc/hosts",
            "a/../../x",
            ".webacp/setup.json",
            "a/.hidden",
            "",
            "a//b",
            "a\\b",
            "C:x",
            "data./x",
        ] {
            let params = json!({ "files": [{ "path": path, "content": "" }] });
            assert!(apply(&dir, &params).is_err(), "{path:?}");
        }
        for name in [
            "data",
            "Data",
            "files",
            "migrations",
            ".webacp",
            "a/b",
            "..",
            "data ",
        ] {
            assert!(
                apply(&dir, &json!({ "upkeep": { "writable": [name] } })).is_err(),
                "{name:?}"
            );
        }
        // One bad entry: nothing is written.
        let mixed = json!({ "rules": "r", "files": [{ "path": "ok.md", "content": "" }, { "path": "../no", "content": "" }] });
        assert!(apply(&dir, &mixed).is_err());
        assert!(!dir.join("ok.md").exists() && setup(&dir).is_none());
        // A setup edited by hand cannot open data/ to the upkeep.
        std::fs::write(
            dir.join(FILE),
            r#"{"upkeep":{"writable":["data","lists"]}}"#,
        )
        .unwrap();
        assert_eq!(setup(&dir).unwrap().upkeep.writable, ["lists"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn links_lead_nowhere() {
        let dir = folder("links");
        let outside = folder("outside");
        std::fs::write(outside.join("secret"), "s").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("away")).unwrap();
        assert!(
            apply(
                &dir,
                &json!({ "files": [{ "path": "away/new.md", "content": "" }] })
            )
            .is_err()
        );
        assert!(!outside.join("new.md").exists());
        assert!(files(&dir, &json!({ "path": "away" })).is_err());
        let listed = files(&dir, &Value::Null).unwrap();
        assert!(
            listed["entries"].as_array().unwrap().is_empty(),
            "neither the link nor .webacp: {listed}"
        );
        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn the_page_sees_what_is_in_the_folder() {
        let dir = folder("list");
        std::fs::create_dir_all(dir.join("lists")).unwrap();
        std::fs::write(dir.join("lists/books.md"), "Dune").unwrap();
        let top = files(&dir, &json!({})).unwrap();
        assert_eq!(
            (
                top["entries"][0]["name"].as_str(),
                top["entries"][0]["folder"].as_bool()
            ),
            (Some("lists"), Some(true))
        );
        let inner = files(&dir, &json!({ "path": "lists" })).unwrap();
        assert_eq!(
            (
                inner["entries"][0]["name"].as_str(),
                inner["entries"][0]["size"].as_u64()
            ),
            (Some("books.md"), Some(4))
        );
        assert!(inner["entries"][0]["modified"].as_u64().is_some());
        for path in ["..", "../..", ".webacp", "/tmp"] {
            assert!(files(&dir, &json!({ "path": path })).is_err(), "{path:?}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
