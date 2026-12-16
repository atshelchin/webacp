//! Files a page gets from this computer: opened to look at
//! (`_webacp/file/read`) or attached to a page tool call, both through
//! [`Channel::page_file`]: never ones that hold secrets (`docs/DESIGN.md` §17).

use super::*;

/// All files together a page tool call may carry (base64 makes them a third bigger;
/// a relay message is at most 32 MiB).
const MAX_ATTACHED_FILE: u64 = 16_000_000;

/// A page opening a file to look at it reads at most this much (2 MB).
const MAX_PREVIEW: u64 = 2_000_000;

/// One part of a file, read with `offset` (1 MiB; base64 in a relay message).
const MAX_RANGE: u64 = 1 << 20;

// Move the potentially multi-MiB strings into the reply. Passing a String
// through json! serializes it by reference into another allocation.
fn text_content(data: Vec<u8>) -> Value {
    Value::String(
        String::from_utf8(data)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
    )
}

fn base64_content(data: &[u8]) -> Value {
    use base64::Engine as _;
    Value::String(base64::engine::general_purpose::STANDARD.encode(data))
}

/// The file can grow between checking metadata and reading it.
fn read_bounded(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::Error::other("file exceeded the read limit"));
    }
    Ok(bytes)
}

/// Whether a file, by its path, likely holds passwords, keys, logins or what
/// was typed: `.env` files, SSH, GPG and cloud credentials, tokens of
/// command line tools (`gh`, `gcloud`, Claude Code, cargo, npm, Docker,
/// Kubernetes, Terraform, Solana), private keys and certificates, wallet
/// keystores, password stores and keychains, browsers' cookies and saved
/// logins, shell histories, git's own folder. Pages never get these, even
/// inside a shared folder: an agent may name one by mistake, or be led to.
/// Looked at on the whole path, whichever folder is shared.
fn sensitive(path: &Path) -> bool {
    const FOLDERS: &[&str] = &[
        ".ssh",
        ".gnupg",
        ".aws",
        ".azure",
        ".gcloud",
        ".kube",
        ".docker",
        ".git",
        ".password-store",
        ".terraform.d",
        ".zsh_sessions",
    ];
    // Folders by the names on the way to them.
    const PLACES: &[&[&str]] = &[
        &[".config", "gh"],
        &[".config", "gcloud"],
        &[".config", "solana"],
        &[".m2"],
        &[".pip"],
        &["library", "keychains"],
        &[".local", "share", "keyrings"],
    ];
    const NAMES: &[&str] = &[
        ".envrc",
        ".claude.json",
        "oauth_creds.json",
        ".yarnrc.yml",
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".pgpass",
        ".git-credentials",
        ".htpasswd",
        ".histfile",
        "credentials",
        "credentials.json",
        "credentials.toml",
        ".credentials.json",
        "secrets.json",
        "secrets.yaml",
        "secrets.yml",
        "service-account.json",
        "auth.json",
        "terraform.tfstate",
        "terraform.tfstate.backup",
        // Browsers' stores: Chrome, Chromium, Brave, Edge; Firefox.
        "cookies",
        "login data",
        "login data for account",
        "web data",
        "local state",
        "cookies.sqlite",
        "logins.json",
        "logins-backup.json",
        "signons.sqlite",
        "key3.db",
        "key4.db",
        // Histories without a dot.
        "fish_history",
        "consolehost_history.txt",
    ];
    const ENDINGS: &[&str] = &[
        ".pem",
        ".key",
        ".ppk",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".kdbx",
        ".ovpn",
        ".gpg",
        ".asc",
        ".keychain",
        ".keychain-db",
    ];
    let names: Vec<String> = path
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect();
    let Some((file, folders)) = names.split_last() else {
        return false;
    };
    if folders.iter().any(|f| FOLDERS.contains(&f.as_str()))
        || PLACES.iter().any(|place| {
            folders
                .windows(place.len())
                .any(|w| w.iter().zip(place.iter()).all(|(a, b)| a == b))
        })
    {
        return true;
    }
    // A database's journal holds what the database does (`Cookies-journal`).
    let store = ["-journal", "-wal", "-shm"]
        .iter()
        .find_map(|end| file.strip_suffix(end))
        .unwrap_or(file);
    if NAMES.contains(&file.as_str()) || NAMES.contains(&store) {
        return true;
    }
    let example = [".example", ".sample", ".template", ".dist"]
        .iter()
        .any(|e| file.ends_with(e));
    (file == ".env" || file.starts_with(".env.") || file.ends_with(".env")) && !example
        || file.starts_with("id_rsa")
        || file.starts_with("id_ed25519")
        || file.starts_with("id_ecdsa")
        || file.starts_with("id_dsa")
        // Ethereum keystores (`keystore/UTC--2016-…--<address>`).
        || file.starts_with("utc--")
        // Shell and REPL histories (`.zsh_history`, `.python_history`).
        || file.starts_with('.') && file.ends_with("_history")
        || ENDINGS.iter().any(|e| file.ends_with(e)) && !file.ends_with(".pub.asc")
}

/// The content type a page gets for a file, by extension. Text and images it
/// shows in place; anything else is offered as a download.
fn mime_of(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "json" => "application/json",
        "csv" => "text/csv",
        "md" | "markdown" => "text/markdown",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "rs" | "go" | "py" | "java" | "c" | "h"
        | "cpp" | "rb" | "php" | "sh" | "toml" | "yaml" | "yml" | "xml" | "sql" | "txt" | "log" => {
            "text/plain"
        }
        _ => "application/octet-stream",
    }
}

impl Channel {
    /// `_webacp/file/read {path, preview?}` → `{path, name, mime, size, modified, text?|base64?}`:
    /// a file the agent named, inside the shared folders (or this app's own),
    /// for the page to show or download. Read-only; nothing outside them, and
    /// never a file that holds secrets ([`sensitive`]).
    ///
    /// With `offset` (and `length`), a part of it instead, of any size file:
    /// `{path, name, mime, size, modified, offset, base64}` with at most
    /// [`MAX_RANGE`] bytes from `offset` (none past the end). Pages play and
    /// seek audio and video, and page through large files, this way
    /// (PROTOCOL.md §3.12).
    pub(super) async fn read_file(&mut self, params: Value) -> Result<Value, Refusal> {
        let (file, meta) = self.shared_file(&params)?;
        tokio::task::spawn_blocking(move || Self::read_contents(file, meta, &params))
            .await
            .map_err(|_| (INVALID_PARAMS, "file reader stopped".into()))?
    }

    /// `_webacp/file/list {cwd?, query?, limit?}` → `{cwd, files: [{path, rel, size}], truncated}`:
    /// bounded workspace file search for `@` mentions, inside shared folders (or this app's own).
    /// Never follows symlinks, skips build/dependency directories, and excludes files matching [`sensitive`].
    pub(super) async fn list_files(&mut self, params: Value) -> Result<Value, Refusal> {
        let raw = params
            .get("cwd")
            .or_else(|| params.get("path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let fallback = self.cwd.as_deref().and_then(|p| p.to_str()).unwrap_or("");
        let target = if raw.is_empty() { fallback } else { raw };
        let dir = self.page_dir(target)?;
        let query = params
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_lowercase();
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(30)
            .clamp(1, 60) as usize;
        tokio::task::spawn_blocking(move || Self::scan_workspace_files(&dir, &query, limit))
            .await
            .map_err(|_| (INVALID_PARAMS, "file scanner stopped".into()))?
    }

    fn page_dir(&self, raw: &str) -> Result<PathBuf, Refusal> {
        let raw = raw.trim();
        if raw.is_empty() {
            return Err((INVALID_PARAMS, "`cwd` is empty".into()));
        }
        let path = match raw
            .strip_prefix("~")
            .filter(|r| r.is_empty() || r.starts_with(['/', '\\']))
        {
            Some(rest) => crate::device::home::home_dir()
                .ok_or((
                    INVALID_PARAMS,
                    "this computer has no home folder".to_string(),
                ))?
                .join(rest.trim_start_matches(['/', '\\'])),
            None => crate::paths::named(&self.cwd.clone().unwrap_or_default(), raw),
        };
        let workspace = self.workspace();
        let folders: Vec<PathBuf> = self
            .cfg
            .roots()
            .into_iter()
            .chain(workspace.clone())
            .collect();
        let (dir, _) = crate::paths::inside_any(&folders, &path, SHARED).map_err(|_| {
            let inside_shared = crate::paths::resolve(&path)
                .is_some_and(|resolved| folders.iter().any(|f| resolved.starts_with(f)));
            if inside_shared {
                (
                    INVALID_PARAMS,
                    format!("{}: no such folder", path.display()),
                )
            } else {
                (
                    INVALID_PARAMS,
                    format!(
                        "{} is not inside a folder this computer shares",
                        path.display()
                    ),
                )
            }
        })?;
        let in_workspace = workspace.as_ref().is_some_and(|w| dir.starts_with(w));
        let own = self
            .cfg
            .home
            .dir()
            .canonicalize()
            .is_ok_and(|home| dir.starts_with(home));
        if (own && !in_workspace) || sensitive(&dir) {
            return Err((
                POLICY_DENIED,
                format!(
                    "{} may hold passwords or keys: webacp does not send it to pages",
                    dir.display()
                ),
            ));
        }
        let meta = std::fs::metadata(&dir).map_err(|e| {
            (
                INVALID_PARAMS,
                format!("cannot read {}: {e}", dir.display()),
            )
        })?;
        if !meta.is_dir() {
            return Err((INVALID_PARAMS, format!("{} is not a folder", dir.display())));
        }
        Ok(dir)
    }

    fn scan_workspace_files(dir: &Path, query: &str, limit: usize) -> Result<Value, Refusal> {
        const MAX_SCAN_FILES: usize = 4_000;
        const MAX_SCAN_DEPTH: usize = 6;
        const SKIP_DIRS: &[&str] = &[
            "node_modules",
            "target",
            ".git",
            ".svelte-kit",
            "dist",
            "build",
            ".next",
            "__pycache__",
            ".venv",
            "venv",
            "coverage",
            ".turbo",
            "out",
        ];

        struct Match {
            tier: u8,
            depth: usize,
            rel: String,
            rel_lower: String,
            path: PathBuf,
            size: u64,
        }

        let tokens: Vec<&str> = query.split_whitespace().collect();
        let mut queue = std::collections::VecDeque::from([(dir.to_path_buf(), 0usize)]);
        let mut visited = 0usize;
        let mut matches: Vec<Match> = Vec::new();

        'walk: while let Some((folder, depth)) = queue.pop_front() {
            let Ok(entries) = std::fs::read_dir(&folder) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let entry_path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                if ft.is_dir() {
                    if depth < MAX_SCAN_DEPTH
                        && !name.starts_with('.')
                        && !SKIP_DIRS.contains(&name.as_str())
                    {
                        queue.push_back((entry_path, depth + 1));
                    }
                    continue;
                }
                if !ft.is_file() {
                    continue;
                }
                visited += 1;
                if sensitive(&entry_path) {
                    if visited >= MAX_SCAN_FILES {
                        break 'walk;
                    }
                    continue;
                }
                let Ok(rel_path) = entry_path.strip_prefix(dir) else {
                    continue;
                };
                let rel = rel_path.to_string_lossy().replace('\\', "/");
                let rel_lower = rel.to_lowercase();
                if !tokens.iter().all(|tok| rel_lower.contains(tok)) {
                    if visited >= MAX_SCAN_FILES {
                        break 'walk;
                    }
                    continue;
                }
                let file_lower = name.to_lowercase();
                let tier = if query.is_empty() || file_lower == query {
                    0
                } else if file_lower.starts_with(query) {
                    1
                } else if file_lower.contains(query) {
                    2
                } else if rel_lower.starts_with(query) {
                    3
                } else {
                    4
                };
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                matches.push(Match {
                    tier,
                    depth,
                    rel,
                    rel_lower,
                    path: entry_path,
                    size,
                });
                if visited >= MAX_SCAN_FILES {
                    break 'walk;
                }
            }
        }

        matches.sort_by(|a, b| {
            (a.tier, a.depth, a.rel.len(), &a.rel_lower).cmp(&(
                b.tier,
                b.depth,
                b.rel.len(),
                &b.rel_lower,
            ))
        });
        matches.truncate(limit);
        let files: Vec<Value> = matches
            .into_iter()
            .map(|m| json!({ "path": m.path, "rel": m.rel, "size": m.size }))
            .collect();
        Ok(json!({
            "cwd": dir,
            "files": files,
            "truncated": visited >= MAX_SCAN_FILES,
        }))
    }

    fn read_contents(
        file: PathBuf,
        meta: std::fs::Metadata,
        params: &Value,
    ) -> Result<Value, Refusal> {
        let name = file
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mime = mime_of(&file);
        let size = meta.len();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let cannot = |e: std::io::Error| {
            (
                INVALID_PARAMS,
                format!("cannot read {}: {e}", file.display()),
            )
        };
        let mut out =
            json!({ "path": file, "name": name, "mime": mime, "size": size, "modified": modified });
        if let Some(offset) = params.get("offset") {
            let offset = offset
                .as_u64()
                .ok_or((INVALID_PARAMS, "`offset` is not a whole number".into()))?;
            let length = match params.get("length") {
                None | Some(Value::Null) => MAX_RANGE,
                Some(v) => v
                    .as_u64()
                    .ok_or((INVALID_PARAMS, "`length` is not a whole number".into()))?
                    .min(MAX_RANGE),
            };
            let length = length.min(size.saturating_sub(offset));
            let mut data = vec![0u8; length as usize];
            if length > 0 {
                use std::io::{Read as _, Seek as _};
                let mut f = std::fs::File::open(&file).map_err(cannot)?;
                f.seek(std::io::SeekFrom::Start(offset)).map_err(cannot)?;
                // A file that shrank since: what is there.
                let mut got = 0;
                while got < data.len() {
                    match f.read(&mut data[got..]).map_err(cannot)? {
                        0 => break,
                        n => got += n,
                    }
                }
                data.truncate(got);
            }
            out["offset"] = json!(offset);
            out["base64"] = base64_content(&data);
            return Ok(out);
        }
        let preview = params
            .get("preview")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let limit = if preview {
            MAX_PREVIEW
        } else {
            MAX_ATTACHED_FILE
        };
        if size > limit {
            return Err((
                INVALID_PARAMS,
                format!(
                    "{} is {} MB; up to {} MB here",
                    file.display(),
                    size / 1_000_000,
                    limit / 1_000_000
                ),
            ));
        }
        let data = read_bounded(&file, limit).map_err(cannot)?;
        if mime.starts_with("text/") || mime == "application/json" {
            out["text"] = text_content(data);
        } else {
            out["base64"] = base64_content(&data);
        }
        Ok(out)
    }

    /// The file `params.path` names, for the page (see [`Channel::page_file`]).
    pub(super) fn shared_file(
        &self,
        params: &Value,
    ) -> Result<(PathBuf, std::fs::Metadata), Refusal> {
        let raw = params.get("path").and_then(Value::as_str).unwrap_or("");
        self.page_file(raw)
    }

    /// The file `raw` names (relative to the conversation's folder, from the
    /// home folder with `~/`, or absolute), resolved: a file inside a shared
    /// folder or this app's own, and not one that holds secrets nor one of
    /// webacp's own settings. Every way file bytes reach a page comes here.
    pub(super) fn page_file(&self, raw: &str) -> Result<(PathBuf, std::fs::Metadata), Refusal> {
        let raw = raw.trim();
        if raw.is_empty() {
            return Err((INVALID_PARAMS, "`path` is empty".into()));
        }
        let path = match raw
            .strip_prefix("~")
            .filter(|r| r.is_empty() || r.starts_with(['/', '\\']))
        {
            // From the home folder (`~/Applications/…`).
            Some(rest) => crate::device::home::home_dir()
                .ok_or((
                    INVALID_PARAMS,
                    "this computer has no home folder".to_string(),
                ))?
                .join(rest.trim_start_matches(['/', '\\'])),
            None => crate::paths::named(&self.cwd.clone().unwrap_or_default(), raw),
        };
        let workspace = self.workspace();
        let folders: Vec<PathBuf> = self
            .cfg
            .roots()
            .into_iter()
            .chain(workspace.clone())
            .collect();
        let (file, _) = crate::paths::inside_any(&folders, &path, SHARED).map_err(|_| {
            // Only distinguish "no such file" inside a shared folder; never probe
            // `path.exists()` outside shared folders (prevents a filesystem oracle).
            let inside_shared = crate::paths::resolve(&path)
                .is_some_and(|resolved| folders.iter().any(|f| resolved.starts_with(f)));
            if inside_shared {
                (INVALID_PARAMS, format!("{}: no such file", path.display()))
            } else {
                (
                    INVALID_PARAMS,
                    format!(
                        "{} is not inside a folder this computer shares",
                        path.display()
                    ),
                )
            }
        })?;
        let in_workspace = workspace.as_ref().is_some_and(|w| file.starts_with(w));
        // webacp's own settings and keys, wherever the shared folders are.
        let own = self
            .cfg
            .home
            .dir()
            .canonicalize()
            .is_ok_and(|home| file.starts_with(home));
        if (own && !in_workspace) || sensitive(&file) {
            return Err((
                POLICY_DENIED,
                format!(
                    "{} may hold passwords or keys: webacp does not send it to pages",
                    file.display()
                ),
            ));
        }
        let meta = std::fs::metadata(&file).map_err(|e| {
            (
                INVALID_PARAMS,
                format!("cannot read {}: {e}", file.display()),
            )
        })?;
        if !meta.is_file() {
            return Err((INVALID_PARAMS, format!("{} is not a file", file.display())));
        }
        Ok((file, meta))
    }

    /// For each argument whose schema says `"x-webacp-file": true`, read the
    /// file the agent named (as [`Channel::page_file`] allows) and pass
    /// `{path, bytes, base64}` instead.
    pub(super) async fn attach_files(
        &mut self,
        tool: &str,
        arguments: &mut Value,
    ) -> Result<(), String> {
        let Some(schema) = self
            .tools
            .iter()
            .find(|t| t.get("name").and_then(Value::as_str) == Some(tool))
        else {
            return Ok(());
        };
        let Some(properties) = schema
            .pointer("/inputSchema/properties")
            .and_then(Value::as_object)
        else {
            return Ok(());
        };
        let Some(args) = arguments.as_object_mut() else {
            return Ok(());
        };
        // Check the entire call before reading or encoding the first file.
        let mut remaining = MAX_ATTACHED_FILE;
        let mut files = Vec::new();
        for (key, spec) in properties {
            if spec.get("x-webacp-file").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            let Some(typed) = args.get(key).and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let (file, meta) = self.page_file(&typed).map_err(|(_, text)| text)?;
            if meta.len() > remaining {
                if remaining < MAX_ATTACHED_FILE {
                    return Err("attachments together exceed 16 MB".into());
                }
                return Err(format!(
                    "{} is {} MB; a page takes files up to {} MB",
                    file.display(),
                    meta.len() / 1_000_000,
                    MAX_ATTACHED_FILE / 1_000_000
                ));
            }
            remaining -= meta.len();
            files.push((key.clone(), file, meta.len()));
        }
        if files.is_empty() {
            return Ok(());
        }
        let attachments = tokio::task::spawn_blocking(move || {
            let mut attachments = Vec::new();
            for (key, file, size) in files {
                let data = read_bounded(&file, size)
                    .map_err(|e| format!("cannot read {}: {e}", file.display()))?;
                let mut attachment = json!({ "path": file, "bytes": data.len() });
                attachment["base64"] = base64_content(&data);
                attachments.push((key, attachment));
            }
            Ok::<_, String>(attachments)
        })
        .await
        .map_err(|_| "attachment reader stopped")??;
        args.extend(attachments);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_content_reuses_valid_utf8_and_replaces_invalid_bytes() {
        let bytes = "书签".repeat(128 * 1024).into_bytes();
        let ptr = bytes.as_ptr();
        let text = text_content(bytes);
        assert_eq!(text.as_str().unwrap().as_ptr(), ptr);
        assert_eq!(text_content(b"one\xfftwo".to_vec()), "one\u{fffd}two");
    }

    #[test]
    fn file_types_by_extension() {
        assert_eq!(mime_of(Path::new("a.png")), "image/png");
        assert_eq!(mime_of(Path::new("report.PDF")), "application/pdf");
        assert_eq!(mime_of(Path::new("notes.md")), "text/markdown");
        assert_eq!(mime_of(Path::new("x.rs")), "text/plain");
        assert_eq!(mime_of(Path::new("blob.bin")), "application/octet-stream");
        assert_eq!(mime_of(Path::new("clip.MP4")), "video/mp4");
        assert_eq!(mime_of(Path::new("talk.m4a")), "audio/mp4");
    }

    #[test]
    fn files_with_secrets_are_never_sent() {
        for path in [
            ".env",
            "app/.env.local",
            "prod.env",
            ".ssh/config",
            "home/.ssh/known_hosts",
            "id_rsa",
            "keys/id_ed25519.pub",
            "certs/server.pem",
            "tls/site.KEY",
            "store.p12",
            ".aws/credentials",
            "credentials",
            "repo/.git/config",
            "secrets.json",
            ".netrc",
            "vault.kdbx",
            "auth.json",
            // What else holds a login, a key or what was typed.
            ".config/gh/hosts.yml",
            "/home/lin/.config/gcloud/application_default_credentials.json",
            ".config/gcloud/legacy_credentials/lin@example.com/adc.json",
            ".gcloud/credentials.db",
            ".claude/.credentials.json",
            ".cargo/credentials",
            ".cargo/credentials.toml",
            ".config/solana/id.json",
            "Library/Keychains/login.keychain-db",
            "/Users/lin/Library/Keychains/ABCD/keychain-2.db",
            "Library/Application Support/Google/Chrome/Default/Cookies",
            "Library/Application Support/Google/Chrome/Default/Login Data",
            "Library/Application Support/Google/Chrome/Default/Login Data-journal",
            ".config/chromium/Default/Cookies",
            "Library/Application Support/BraveSoftware/Brave-Browser/Default/Login Data",
            "AppData/Local/Microsoft/Edge/User Data/Default/Login Data For Account",
            "AppData/Local/Google/Chrome/User Data/Default/Web Data",
            "AppData/Local/Google/Chrome/User Data/Local State",
            ".mozilla/firefox/x.default/logins.json",
            "Library/Application Support/Firefox/Profiles/x.default/key4.db",
            "Library/Application Support/Firefox/Profiles/x.default/cookies.sqlite",
            ".ethereum/keystore/UTC--2016-03-22T12-57-55.920751759Z--7e5f4552091a69125d5dfcb7b8c2659029395bdf",
            "geth/keystore/utc--2020-01-01T00-00-00.0Z--abc",
            ".zsh_history",
            ".bash_history",
            ".python_history",
            ".node_repl_history",
            ".psql_history",
            ".local/share/fish/fish_history",
            "AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine/ConsoleHost_history.txt",
            ".zsh_sessions/ABC.history",
            ".netrc",
            ".npmrc",
            ".pypirc",
            ".docker/config.json",
            ".kube/config",
            ".aws/config",
            ".azure/accessTokens.json",
            ".terraform.d/credentials.tfrc.json",
            "deploy/server.pem",
            "deploy/server.key",
            "deploy/client.p12",
            "deploy/client.pfx",
            ".git-credentials",
            ".password-store/mail.gpg",
            ".local/share/keyrings/login.keyring",
        ] {
            assert!(sensitive(Path::new(path)), "{path} should be refused");
        }
        for path in [
            "README.md",
            ".env.example",
            "config/.env.sample",
            "src/environment.ts",
            "report.pdf",
            "keyboard.png",
            "notes/keys.md",
            "monkey.json",
            ".github/workflows/ci.yml",
            ".gitignore",
            "photos/id_card.jpg",
            ".config/nvim/init.lua",
            "src/history.ts",
            "docs/cookies.md",
            "keystore/README.md",
            ".claude/settings.json",
        ] {
            assert!(!sensitive(Path::new(path)), "{path} should be allowed");
        }
    }
}
