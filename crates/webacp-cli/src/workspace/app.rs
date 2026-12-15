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

use std::io::{self, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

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
        params => Request::deserialize(params).map_err(|e| e.to_string())?,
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
    parents(dir, relative, true)?;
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

/// Check each parent without following links. A conditional write must not
/// recreate a folder that disappeared since the page read its file.
fn parents(dir: &Path, relative: &Path, create: bool) -> io::Result<()> {
    use std::io::ErrorKind::{AlreadyExists, NotFound};
    let mut at = dir.to_path_buf();
    if !at.symlink_metadata()?.is_dir() {
        return Err(io::Error::other("the workspace is not a folder"));
    }
    for part in relative.parent().into_iter().flat_map(Path::components) {
        at.push(part);
        let meta = match at.symlink_metadata() {
            Ok(meta) => meta,
            Err(e) if create && e.kind() == NotFound => match std::fs::create_dir(&at) {
                Ok(()) => continue,
                Err(e) if e.kind() == AlreadyExists => at.symlink_metadata()?,
                Err(e) => return Err(e),
            },
            Err(e) => return Err(e),
        };
        if !meta.is_dir() {
            return Err(io::Error::other("a part of the path is not a folder"));
        }
    }
    Ok(())
}

/// `_webacp/workspace/write {path, content, ifSha256?}` → `{path, bytes}`: the app
/// writes a text file of its own folder, new or over one that is there (its
/// pages keep their own documents: an answer on a proposal, a note). Not in
/// data/, files/ or migrations/ (the agents' and webacp's), nothing hidden,
/// never through a link, at most `MAX_FILE_BYTES`; the file is replaced
/// whole or not at all. With `ifSha256`, also reports `written` and only
/// replaces a file that still has the expected bytes.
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
    let expected = match params.get("ifSha256") {
        None => None,
        Some(Value::String(hash))
            if hash.len() == 64
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) =>
        {
            Some(hash.as_str())
        }
        Some(_) => return Err("`ifSha256` must be 64 lowercase hexadecimal digits".into()),
    };
    let relative = plain(path)?;
    let first = relative
        .components()
        .next()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .unwrap_or_default();
    if relative.components().count() > 1 && !top_folder(&first) {
        return Err(format!("{path:?}: not in data/, files/ or migrations/"));
    }
    let failed = |e| format!("cannot write {path:?}: {e}");
    let changed = || Ok(json!({ "path": path, "written": false, "reason": "changed" }));
    // Keep the same lock from check through rename, even for unconditional
    // writes. The channel runs this on a blocking worker.
    let _writing = lock_writes(dir);
    #[cfg(unix)]
    let _folder = lock_folder(dir).map_err(failed)?;
    let target = dir.join(&relative);
    let checked =
        parents(dir, &relative, expected.is_none()).and_then(|()| check_file(&target, expected));
    match checked {
        Ok(true) => {}
        Ok(false) => return changed(),
        Err(e) if expected.is_some() && e.kind() == io::ErrorKind::NotFound => return changed(),
        Err(e) => return Err(failed(e)),
    }
    replace(&target, content.as_bytes()).map_err(failed)?;
    let mut reply = json!({ "path": path, "bytes": content.len() });
    if expected.is_some() {
        reply["written"] = Value::Bool(true);
    }
    Ok(reply)
}

/// Always serialize writes for the same resolved app folder, including
/// when a directory lock is unavailable. Bound the table independently
/// of how many workspaces the device visits.
fn lock_writes(dir: &Path) -> std::sync::MutexGuard<'static, ()> {
    use std::hash::{DefaultHasher, Hash as _, Hasher as _};
    use std::sync::Mutex;
    static WRITES: [Mutex<()>; 64] = [const { Mutex::new(()) }; 64];
    let mut hash = DefaultHasher::new();
    dir.hash(&mut hash);
    WRITES[hash.finish() as usize % WRITES.len()]
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

/// Lock the stable directory across processes where supported. No lock
/// file in the app's tree, and no unbounded wait for an unrelated holder.
#[cfg(unix)]
fn lock_folder(dir: &Path) -> io::Result<Option<std::fs::File>> {
    use std::fs::TryLockError;
    use std::io::ErrorKind::{InvalidInput, IsADirectory, NotFound, PermissionDenied, Unsupported};
    use std::os::unix::fs::OpenOptionsExt as _;
    use std::time::{Duration, Instant};
    // A directory can be writable without being readable. Some file
    // systems require a writable descriptor for an exclusive lock.
    let unsupported = |e: &io::Error| {
        matches!(
            e.kind(),
            Unsupported | InvalidInput | IsADirectory | PermissionDenied
        ) || e.raw_os_error() == Some(libc::EBADF)
    };
    let folder = match std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
    {
        Ok(folder) => folder,
        // parents() handles a missing workspace like any missing parent.
        Err(e) if unsupported(&e) || e.kind() == NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let start = Instant::now();
    loop {
        match folder.try_lock() {
            Ok(()) => return Ok(Some(folder)),
            Err(TryLockError::WouldBlock) if start.elapsed() < Duration::from_secs(1) => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(TryLockError::WouldBlock) => return Err(io::Error::other("workspace is busy")),
            Err(TryLockError::Error(e)) if unsupported(&e) => return Ok(None),
            Err(TryLockError::Error(e)) => return Err(e),
        }
    }
}

/// An existing target must be a regular file. Hash the raw bytes, with
/// a hard read limit even if another program grows the file after stat.
fn check_file(target: &Path, expected: Option<&str>) -> io::Result<bool> {
    let meta = match target.symlink_metadata() {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Err(io::Error::other("not a file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(expected.is_none()),
        Err(e) => return Err(e),
    };
    let Some(expected) = expected else {
        return Ok(true);
    };
    if meta.len() > MAX_FILE_BYTES as u64 {
        return Ok(false);
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(target)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("not a file"));
    }
    let mut hash = Sha256::new();
    let bytes = io::copy(&mut file.take(MAX_FILE_BYTES as u64 + 1), &mut hash)?;
    Ok(bytes <= MAX_FILE_BYTES as u64 && format!("{:x}", hash.finalize()) == expected)
}

/// Only clean up a file we created. A pre-existing file or symlink at
/// the temporary name must never be opened for writing or unlinked.
fn replace(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let nonce = getrandom::u64().map_err(|e| io::Error::other(e.to_string()))?;
    let temp = target.with_file_name(format!(".webacp-{nonce:016x}.tmp"));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)?;
    let written = file.write_all(bytes);
    drop(file);
    let result = written.and_then(|()| std::fs::rename(&temp, target));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

/// Keep the setup, whole or not at all (two tabs may set up at once).
fn save(dir: &Path, setup: &Setup) -> io::Result<()> {
    parents(dir, Path::new(FILE), false)?;
    let target = dir.join(FILE);
    check_file(&target, None)?;
    replace(&target, &serde_json::to_vec_pretty(setup)?)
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
        assert_eq!(
            w("notes.md", "a note").unwrap(),
            json!({"path": "notes.md", "bytes": 6})
        );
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
    fn a_conditional_write_compares_the_original_bytes_and_never_recreates_a_file() {
        let dir = folder("compare");
        let target = dir.join("notes/draft");
        let request = json!({
            "path": "notes/draft", "content": "新",
            "ifSha256": "e9489f37fb3051e9efa1dc916004d7274e7b63975e3209708947267f2393a9be"
        });
        let changed = json!({"path": "notes/draft", "written": false, "reason": "changed"});
        assert_eq!(write(&dir, &request).unwrap(), changed);
        assert!(!dir.join("notes").exists());
        std::fs::create_dir(dir.join("notes")).unwrap();
        std::fs::write(&target, [0, 255, 13, 10]).unwrap();
        assert_eq!(
            write(&dir, &request).unwrap(),
            json!({"path": "notes/draft", "written": true, "bytes": 3})
        );
        assert_eq!(write(&dir, &request).unwrap(), changed);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "新");
        std::fs::remove_file(&target).unwrap();
        assert_eq!(write(&dir, &request).unwrap(), changed);
        assert!(!target.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn conditional_writes_validate_the_digest_and_cap_the_old_file() {
        let dir = folder("limits");
        let target = dir.join("note");
        let request = |expected: Value| {
            write(
                &dir,
                &json!({"path":"note", "content":"saved", "ifSha256":expected}),
            )
        };
        for bad in [
            Value::Null,
            json!(false),
            json!(1),
            json!("a".repeat(63)),
            json!("a".repeat(65)),
            json!("A".repeat(64)),
            json!("g".repeat(64)),
            json!(" ".repeat(64)),
        ] {
            assert!(request(bad).unwrap_err().contains("ifSha256"));
        }
        assert!(!target.exists());
        for size in [MAX_FILE_BYTES + 1, MAX_FILE_BYTES] {
            let bytes = vec![0; size];
            std::fs::write(&target, &bytes).unwrap();
            let reply = request(json!(format!("{:x}", Sha256::digest(&bytes)))).unwrap();
            if size > MAX_FILE_BYTES {
                assert_eq!(
                    reply,
                    json!({"path":"note", "written":false, "reason":"changed"})
                );
                assert_eq!(std::fs::read(&target).unwrap(), bytes);
            } else {
                assert_eq!(reply["written"], true);
                assert_eq!(std::fs::read_to_string(&target).unwrap(), "saved");
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_one_page_can_replace_the_same_revision() {
        let dir = folder("race");
        let target = dir.join("note");
        std::fs::write(&target, "before").unwrap();
        let hash = format!("{:x}", Sha256::digest(b"before"));
        let barrier = std::sync::Barrier::new(2);
        let attempt = |content: &str| {
            let params = json!({"path":"note", "content":content, "ifSha256":hash});
            barrier.wait();
            write(&dir, &params).unwrap()
        };
        let (a, b) = std::thread::scope(|scope| {
            let first = scope.spawn(|| attempt("first"));
            let second = attempt("second");
            (first.join().unwrap(), second)
        });
        let (winner, loser) = if a["written"] == true {
            ("first", b)
        } else {
            assert_eq!(b["written"], true);
            ("second", a)
        };
        assert_eq!(
            loser,
            json!({"path":"note", "written":false, "reason":"changed"})
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), winner);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_replacement_leaves_no_temporary_file() {
        let dir = folder("cleanup");
        let target = dir.join("folder");
        std::fs::create_dir(&target).unwrap();
        assert!(replace(&target, b"test").is_err());
        assert!(target.is_dir());
        assert_eq!(dir.read_dir().unwrap().count(), 2);
        assert!(
            write(
                &dir,
                &json!({"path":"folder", "content":"x", "ifSha256":"a".repeat(64)})
            )
            .is_err()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn neither_setup_nor_page_writes_follow_links() {
        use std::os::unix::fs::symlink;
        let dir = folder("write-links");
        let outside = folder("outside-writes");
        let other = outside.join("file");
        std::fs::write(&other, "unchanged").unwrap();
        let old_temp = dir.join(format!(".note.webacp-{}", std::process::id()));
        symlink(&other, &old_temp).unwrap();
        write(&dir, &json!({"path":"note","content":"new"})).unwrap();
        assert!(old_temp.is_symlink());
        symlink(&other, dir.join("link")).unwrap();
        symlink(&outside, dir.join("out")).unwrap();
        for path in [
            "link",
            "out/file",
            "../file",
            ".webacp/setup.json",
            "data/file",
        ] {
            assert!(write(&dir, &json!({
                "path":path, "content":"new", "ifSha256":format!("{:x}", Sha256::digest(b"unchanged"))
            })).is_err(), "{path}");
        }
        symlink(&other, dir.join(FILE)).unwrap();
        assert!(apply(&dir, &Value::Null).is_err());
        std::fs::remove_dir_all(dir.join(".webacp")).unwrap();
        symlink(&outside, dir.join(".webacp")).unwrap();
        assert!(apply(&dir, &Value::Null).is_err());
        assert!(!outside.join("setup.json").exists());
        assert_eq!(std::fs::read_to_string(other).unwrap(), "unchanged");
        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(outside).unwrap();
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
