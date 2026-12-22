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

pub(crate) fn is_sensitive(path: &Path) -> bool {
    sensitive(path)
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
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "doc" => "application/msword",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xlsm" => "application/vnd.ms-excel.sheet.macroenabled.12",
        "xlsb" => "application/vnd.ms-excel.sheet.binary.macroenabled.12",
        "xls" => "application/ms-excel",
        "ods" => "application/vnd.oasis.opendocument.spreadsheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "ppt" => "application/vnd.ms-powerpoint",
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

/// Unique monotonic prefix for uploaded files.
fn unique_upload_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    ms * 1000 + NEXT.fetch_add(1, Ordering::Relaxed) % 1000
}

/// Sanitize a browser-supplied filename so it stays a single benign file inside `uploads/`.
fn safe_upload_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']);
    let mut name = if trimmed.is_empty() {
        "attachment.bin".to_string()
    } else {
        trimmed.to_string()
    };
    if name.chars().count() > 120 {
        if let Some((stem, ext)) = name.rsplit_once('.')
            && !ext.is_empty()
            && ext.chars().count() <= 16
        {
            let keep = 120usize.saturating_sub(ext.chars().count() + 1);
            let short_stem: String = stem.chars().take(keep.max(1)).collect();
            name = format!("{short_stem}.{ext}");
        } else {
            name = name.chars().take(120).collect();
        }
    }
    if sensitive(Path::new(&name)) {
        name = format!("upload_{name}.uploaded");
    }
    name
}

fn ensure_plain_dir(dir: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(std::io::Error::other("upload path is not a folder"));
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(dir),
        Err(e) => Err(e),
    }
}

fn prune_old_uploads(dir: &Path) {
    use std::time::{Duration, SystemTime};
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let max_age = Duration::from_secs(7 * 24 * 3600);
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|d| d > max_age);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn clean_raw_mime(raw: Option<&str>) -> Option<String> {
    let mime = raw?.split(';').next()?.trim().to_ascii_lowercase();
    let (ty, sub) = mime.split_once('/')?;
    let valid = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
    };
    if !valid(ty) || !valid(sub) {
        return None;
    }
    // Never reflect executable markup MIME types from client input.
    if matches!(
        mime.as_str(),
        "text/html" | "application/xhtml+xml" | "image/svg+xml"
    ) {
        return None;
    }
    Some(mime)
}

/// An uploaded attachment saved on this computer for the agent and preview.
pub(super) struct SavedUpload {
    pub path: PathBuf,
    pub name: String,
    pub mime: String,
    pub size: usize,
}

impl Channel {
    /// Target directory for browser-uploaded attachments (`<workspace>/files/uploads`
    /// when scoped to an app, else the user's private webacp data dir).
    pub(super) fn upload_dir(&self) -> Result<PathBuf, Refusal> {
        if let Some((app_name, origin, label)) = self.app() {
            let (workspace, _) =
                crate::workspace::ensure(&self.cfg.apps_dir, &app_name, origin.as_deref(), &label)
                    .map_err(|e| {
                        (
                            POLICY_DENIED,
                            format!(
                                "Could not make the app's folder in {}: {e}",
                                self.cfg.apps_dir.display()
                            ),
                        )
                    })?;
            let files = workspace.join("files");
            ensure_plain_dir(&files)
                .map_err(|e| (INVALID_PARAMS, format!("cannot open files folder: {e}")))?;
            let uploads = files.join("uploads");
            ensure_plain_dir(&uploads)
                .map_err(|e| (INVALID_PARAMS, format!("cannot open uploads folder: {e}")))?;
            return uploads
                .canonicalize()
                .map_err(|e| (INVALID_PARAMS, format!("cannot open uploads folder: {e}")));
        }
        let data = self.cfg.home.data_dir();
        std::fs::create_dir_all(&data)
            .map_err(|e| (INVALID_PARAMS, format!("cannot open data folder: {e}")))?;
        let uploads = data.join("uploads");
        crate::device::home::private_dir(&uploads)
            .map_err(|e| (INVALID_PARAMS, format!("cannot open uploads folder: {e}")))?;
        uploads
            .canonicalize()
            .map_err(|e| (INVALID_PARAMS, format!("cannot open uploads folder: {e}")))
    }

    pub(super) fn save_uploaded_bytes(
        dir: &Path,
        raw_name: &str,
        raw_mime: Option<&str>,
        b64: &str,
    ) -> Result<SavedUpload, Refusal> {
        use base64::Engine as _;
        let trimmed_name = raw_name.trim();
        if trimmed_name.is_empty() {
            return Err((INVALID_PARAMS, "`name` is required".into()));
        }
        let b64 = b64.trim();
        let approx_bytes = (b64.len() / 4) * 3;
        if approx_bytes > MAX_ATTACHED_FILE as usize + 64 {
            return Err((
                INVALID_PARAMS,
                format!(
                    "attachments may be at most {} MB",
                    MAX_ATTACHED_FILE / 1_000_000
                ),
            ));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|_| (INVALID_PARAMS, "`base64` is not valid base64".into()))?;
        if bytes.len() as u64 > MAX_ATTACHED_FILE {
            return Err((
                INVALID_PARAMS,
                format!(
                    "attachments may be at most {} MB",
                    MAX_ATTACHED_FILE / 1_000_000
                ),
            ));
        }
        prune_old_uploads(dir);
        let clean_name = safe_upload_name(trimmed_name);
        let path = dir.join(format!("{}-{clean_name}", unique_upload_id()));
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .and_then(|mut file| {
                use std::io::Write as _;
                file.write_all(&bytes)
            })
            .map_err(|e| (INVALID_PARAMS, format!("cannot save uploaded file: {e}")))?;
        let detected = mime_of(&path);
        let mime = if detected != "application/octet-stream" {
            detected.to_string()
        } else {
            clean_raw_mime(raw_mime).unwrap_or_else(|| detected.to_string())
        };
        Ok(SavedUpload {
            path,
            name: clean_name,
            mime,
            size: bytes.len(),
        })
    }

    pub(super) fn pre_extract_upload(saved: &SavedUpload) -> Option<Value> {
        if !crate::docs::is_supported_path(&saved.path)
            && !crate::docs::is_supported_name(&saved.name)
        {
            return None;
        }
        let doc = crate::docs::extract_file(
            &saved.path,
            &crate::docs::ExtractOptions {
                max_chars: Some(24_000),
                ..Default::default()
            },
        )
        .ok()?;

        let mut md_path: Option<PathBuf> = None;
        if !doc.empty_text_layer && !doc.markdown.trim().is_empty() {
            let candidate = PathBuf::from(format!("{}.md", saved.path.display()));
            if std::fs::write(&candidate, doc.markdown.as_bytes()).is_ok() {
                md_path = Some(candidate);
            }
        }

        let char_len = doc.markdown.chars().count();
        let inline_md = (!doc.truncated && char_len <= 16_000).then(|| doc.markdown.clone());
        let preview = (!doc.markdown.is_empty() && inline_md.is_none()).then(|| {
            let mut s: String = doc.markdown.chars().take(2_000).collect();
            if char_len > 2_000 {
                s.push_str("\n…");
            }
            s
        });
        let sheet_meta: Option<Vec<Value>> = doc.sheets.as_ref().map(|sheets| {
            sheets
                .iter()
                .map(|s| {
                    json!({
                        "name": s.name,
                        "totalRows": s.total_rows,
                        "totalCols": s.total_cols,
                    })
                })
                .collect()
        });

        Some(json!({
            "format": doc.format,
            "pageCount": doc.page_count,
            "sheets": sheet_meta,
            "mdPath": md_path,
            "markdown": inline_md,
            "preview": preview,
            "truncated": doc.truncated || char_len > 16_000,
            "emptyTextLayer": doc.empty_text_layer,
            "hint": doc.hint,
        }))
    }

    /// `_webacp/file/upload {name, mime?, base64}` → `{path, name, mime, size, extracted?}`:
    /// saves a file attached in the browser (PDF, document, archive, audio/video)
    /// into this app's `files/uploads/` folder so the agent can read it locally
    /// and `_webacp/file/read` can reopen it across reloads.
    pub(super) async fn upload_file(&mut self, params: Value) -> Result<Value, Refusal> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or((INVALID_PARAMS, "`name` is required".into()))?
            .to_string();
        let raw_mime = params
            .get("mime")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let b64 = params
            .get("base64")
            .and_then(Value::as_str)
            .ok_or((INVALID_PARAMS, "`base64` is required".into()))?
            .to_string();
        let dir = self.upload_dir()?;
        let (saved, extracted) = tokio::task::spawn_blocking(move || {
            let saved = Self::save_uploaded_bytes(&dir, &name, raw_mime.as_deref(), &b64)?;
            let extracted = Self::pre_extract_upload(&saved);
            Ok::<_, Refusal>((saved, extracted))
        })
        .await
        .map_err(|_| (INVALID_PARAMS, "file uploader stopped".into()))??;
        let mut out = json!({
            "path": saved.path,
            "name": saved.name,
            "mime": saved.mime,
            "size": saved.size,
        });
        if let Some(ext) = extracted {
            out["extracted"] = ext;
        }
        Ok(out)
    }

    /// `_webacp/file/extract {path? | base64?, name?, pages?, sheet?, rows?, maxChars?}`:
    /// extracts structured Markdown/tables/slides from a PDF or Office document (`docs.rs`)
    /// for both agent context and rich browser preview.
    pub(super) async fn extract_file(&mut self, params: Value) -> Result<Value, Refusal> {
        let opts = crate::docs::ExtractOptions {
            pages: params
                .get("pages")
                .and_then(Value::as_str)
                .map(str::to_owned),
            sheet: params
                .get("sheet")
                .and_then(Value::as_str)
                .map(str::to_owned),
            rows: params
                .get("rows")
                .and_then(Value::as_str)
                .map(str::to_owned),
            max_chars: params
                .get("maxChars")
                .or_else(|| params.get("max_chars"))
                .and_then(Value::as_u64)
                .map(|n| n as usize),
        };
        if params.get("path").and_then(Value::as_str).is_some() {
            let (file, _) = self.shared_file(&params)?;
            let doc = tokio::task::spawn_blocking(move || crate::docs::extract_file(&file, &opts))
                .await
                .map_err(|_| (INVALID_PARAMS, "document extractor stopped".into()))?
                .map_err(|e| (INVALID_PARAMS, format!("{e:#}")))?;
            return serde_json::to_value(doc).map_err(|e| {
                (
                    INVALID_PARAMS,
                    format!("failed to encode extracted doc: {e}"),
                )
            });
        }
        let b64 = params
            .get("base64")
            .and_then(Value::as_str)
            .ok_or((
                INVALID_PARAMS,
                "either `path` or `base64` is required".into(),
            ))?
            .to_string();
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("document")
            .to_string();
        let approx_bytes = (b64.trim().len() / 4) * 3;
        if approx_bytes > MAX_ATTACHED_FILE as usize + 64 {
            return Err((
                INVALID_PARAMS,
                format!(
                    "documents may be at most {} MB",
                    MAX_ATTACHED_FILE / 1_000_000
                ),
            ));
        }
        let doc = tokio::task::spawn_blocking(move || {
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|_| (INVALID_PARAMS, "`base64` is not valid base64".into()))?;
            if bytes.len() as u64 > MAX_ATTACHED_FILE {
                return Err((
                    INVALID_PARAMS,
                    format!(
                        "documents may be at most {} MB",
                        MAX_ATTACHED_FILE / 1_000_000
                    ),
                ));
            }
            crate::docs::extract_bytes(&bytes, &name, &opts)
                .map_err(|e| (INVALID_PARAMS, format!("{e:#}")))
        })
        .await
        .map_err(|_| (INVALID_PARAMS, "document extractor stopped".into()))??;
        serde_json::to_value(doc).map_err(|e| {
            (
                INVALID_PARAMS,
                format!("failed to encode extracted doc: {e}"),
            )
        })
    }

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
        assert_eq!(
            mime_of(Path::new("spec.docx")),
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        );
        assert_eq!(
            mime_of(Path::new("sheet.xlsx")),
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        assert_eq!(
            mime_of(Path::new("deck.pptx")),
            "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        );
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

    #[test]
    fn upload_names_and_bytes_stay_confined_and_readable() {
        assert_eq!(
            safe_upload_name("../../.ssh/id_rsa"),
            "upload_id_rsa.uploaded"
        );
        assert!(!sensitive(Path::new(&safe_upload_name(
            "../../.ssh/id_rsa"
        ))));
        assert!(!sensitive(Path::new(&safe_upload_name(".env"))));
        assert!(!sensitive(Path::new(&safe_upload_name("prod.env"))));
        assert!(!sensitive(Path::new(&safe_upload_name("server.key"))));
        assert_eq!(
            safe_upload_name("AI 应用开发-谢钦-2026.6.pdf"),
            "AI 应用开发-谢钦-2026.6.pdf"
        );

        let dir = std::env::temp_dir().join(format!("webacp-upload-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let pdf_bytes = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n";
        let pdf_b64 = base64_content(pdf_bytes);
        let saved = Channel::save_uploaded_bytes(
            &dir,
            "../../resume.pdf",
            Some("text/html"),
            pdf_b64.as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(saved.name, "resume.pdf");
        assert_eq!(saved.mime, "application/pdf");
        assert_eq!(saved.size, pdf_bytes.len());
        assert!(saved.path.starts_with(&dir));
        assert_eq!(std::fs::read(&saved.path).unwrap(), pdf_bytes);

        // Oversized base64 is rejected cleanly before decoding.
        let too_big = "A".repeat(((MAX_ATTACHED_FILE as usize + 128) * 4) / 3);
        let err = Channel::save_uploaded_bytes(&dir, "huge.pdf", Some("application/pdf"), &too_big);
        assert!(matches!(err, Err((INVALID_PARAMS, _))));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pre_extract_upload_writes_markdown_sidecar_for_docx() {
        let dir = std::env::temp_dir().join(format!("webacp-preextract-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let docx = crate::docs::tests::build_minimal_docx();
        let b64 = base64_content(&docx);
        let saved =
            Channel::save_uploaded_bytes(&dir, "brief.docx", None, b64.as_str().unwrap()).unwrap();
        let extracted = Channel::pre_extract_upload(&saved).expect("pre-extracted docx");
        assert_eq!(extracted["format"], "docx");
        assert!(
            extracted["markdown"]
                .as_str()
                .unwrap_or("")
                .contains("Zero-dependency Rust extraction works."),
            "{extracted}"
        );
        let sidecar = PathBuf::from(format!("{}.md", saved.path.display()));
        assert!(
            sidecar.is_file(),
            "sidecar .md missing at {}",
            sidecar.display()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // The harness speaks to the device over a Unix socket.
    #[cfg(unix)]
    #[tokio::test]
    async fn channel_uploads_extracts_docs_and_routes_protected_app_api() {
        let device = super::super::harness::Device::new("docs-and-api");
        let mut page = device.connect(1, "k1").await;

        let xlsx = crate::docs::tests::build_minimal_xlsx();
        let b64 = base64_content(&xlsx);
        let up_id = page.request(
            "_webacp/file/upload",
            json!({ "name": "finance.xlsx", "base64": b64 }),
        );
        let (up, _) = page.answer(up_id).await;
        assert!(up.get("error").is_none(), "{up}");
        let uploaded_path = up["result"]["path"].as_str().unwrap().to_string();
        assert_eq!(up["result"]["extracted"]["format"], "xlsx", "{up}");
        assert_eq!(
            up["result"]["extracted"]["sheets"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        let ex_id = page.request(
            "_webacp/file/extract",
            json!({ "path": uploaded_path, "sheet": "Costs" }),
        );
        let (ex, _) = page.answer(ex_id).await;
        assert!(ex.get("error").is_none(), "{ex}");
        assert_eq!(ex["result"]["sheets"][0]["name"], "Costs", "{ex}");

        // Pages cannot overwrite `api/` endpoints over `_webacp/workspace/write`.
        let evil_id = page.request(
            "_webacp/workspace/write",
            json!({ "path": "api/evil.ts", "content": "export default () => 'pwn';" }),
        );
        let (evil, _) = page.answer(evil_id).await;
        assert!(
            evil.get("error").is_some(),
            "expected api/ write refusal: {evil}"
        );

        // Local endpoint installed on the computer serves `_webacp/api` over encrypted RPC.
        if crate::workspace::api::find_bun(&device.cfg.env).is_some() {
            let ws_id = page.request("_webacp/workspace", json!({}));
            let (ws_res, _) = page.answer(ws_id).await;
            let ws = PathBuf::from(ws_res["result"]["path"].as_str().expect("workspace path"));
            std::fs::write(
                ws.join("api/todos.ts"),
                r#"export default async function(req: Request, ctx: any) {
                    const db = ctx.db("todos.sqlite");
                    db.run("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
                    if (req.method === "POST") {
                        db.run("INSERT INTO items (title) VALUES (?)", [ctx.body?.title || "Untitled"]);
                    }
                    return { ok: true, items: db.query("SELECT id, title FROM items ORDER BY id").all() };
                }"#,
            )
            .unwrap();

            let post_id = page.request(
                "_webacp/api",
                json!({ "path": "/todos", "method": "POST", "body": { "title": "Ship Rust parser" } }),
            );
            let (post, _) = page.answer(post_id).await;
            assert!(post.get("error").is_none(), "{post}");
            assert_eq!(post["result"]["ok"], true, "{post}");
            assert_eq!(
                post["result"]["body"]["items"][0]["title"], "Ship Rust parser",
                "{post}"
            );
        }
    }
}
