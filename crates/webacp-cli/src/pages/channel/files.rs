//! Files a page gets from this computer: opened to look at
//! (`_webacp/file/read`) or attached to a page tool call, never ones that
//! hold secrets (`docs/DESIGN.md` §17).

use super::*;

/// Files a page tool call may carry (base64 makes them a third bigger;
/// a relay message is at most 32 MiB).
const MAX_ATTACHED_FILE: u64 = 16_000_000;

/// A page opening a file to look at it reads at most this much (2 MB).
const MAX_PREVIEW: u64 = 2_000_000;

/// One part of a file, read with `offset` (1 MiB; base64 in a relay message).
const MAX_RANGE: u64 = 1 << 20;

/// Whether a file, by its path inside a shared folder, likely holds passwords
/// or keys: `.env` files, SSH, GPG and cloud credentials, private keys and
/// certificates, password stores, git's own folder. Pages never get these,
/// even inside a shared folder: an agent may name one by mistake, or be led
/// to.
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
    ];
    const NAMES: &[&str] = &[
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".pgpass",
        ".git-credentials",
        ".htpasswd",
        "credentials",
        "credentials.json",
        "secrets.json",
        "secrets.yaml",
        "secrets.yml",
        "service-account.json",
        "auth.json",
    ];
    const ENDINGS: &[&str] = &[
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".kdbx",
        ".ovpn",
        ".gpg",
        ".asc",
    ];
    let names: Vec<String> = path
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
        .collect();
    let Some((file, folders)) = names.split_last() else {
        return false;
    };
    if folders.iter().any(|f| FOLDERS.contains(&f.as_str())) || NAMES.contains(&file.as_str()) {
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
    pub(super) fn read_file(&self, params: &Value) -> Result<Value, Refusal> {
        let (file, meta) = self.shared_file(params)?;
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
        use base64::Engine as _;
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
            out["base64"] = json!(base64::engine::general_purpose::STANDARD.encode(&data));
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
        let data = std::fs::read(&file).map_err(cannot)?;
        if mime.starts_with("text/") || mime == "application/json" {
            out["text"] = json!(String::from_utf8_lossy(&data));
        } else {
            out["base64"] = json!(base64::engine::general_purpose::STANDARD.encode(&data));
        }
        Ok(out)
    }

    /// The file `params.path` names (relative to the conversation's folder,
    /// from the home folder with `~/`, or absolute), resolved: a file inside a shared folder or this app's own,
    /// and not one that holds secrets.
    pub(super) fn shared_file(
        &self,
        params: &Value,
    ) -> Result<(PathBuf, std::fs::Metadata), Refusal> {
        let raw = params
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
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
            None if Path::new(raw).is_absolute() => PathBuf::from(raw),
            None => self.cwd.clone().unwrap_or_default().join(raw),
        };
        let file = path
            .canonicalize()
            .map_err(|_| (INVALID_PARAMS, format!("{}: no such file", path.display())))?;
        let workspace = self.workspace();
        let in_workspace = workspace.as_ref().is_some_and(|w| file.starts_with(w));
        let Some(root) = self
            .cfg
            .roots()
            .into_iter()
            .chain(workspace.clone())
            .filter(|root| file.starts_with(root))
            .max_by_key(|root| root.components().count())
        else {
            return Err((
                INVALID_PARAMS,
                format!(
                    "{} is not inside a folder this computer shares",
                    file.display()
                ),
            ));
        };
        // webacp's own settings and keys, wherever the shared folders are.
        let own = self
            .cfg
            .home
            .dir()
            .canonicalize()
            .is_ok_and(|home| file.starts_with(home));
        if (own && !in_workspace) || sensitive(file.strip_prefix(&root).unwrap_or(&file)) {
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
    /// file the agent named (inside the shared folders; relative to the
    /// session's folder) and pass `{path, bytes, base64}` instead.
    pub(super) fn attach_files(&self, tool: &str, arguments: &mut Value) -> Result<(), String> {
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
        for (key, spec) in properties {
            if spec.get("x-webacp-file").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            let Some(typed) = args.get(key).and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let path = Path::new(&typed);
            let path = if path.is_absolute() {
                path.to_path_buf()
            } else {
                self.cwd.clone().unwrap_or_default().join(path)
            };
            let file = path
                .canonicalize()
                .map_err(|_| format!("{}: no such file", path.display()))?;
            let workspace = self.workspace();
            if !self
                .cfg
                .roots()
                .iter()
                .chain(workspace.as_ref())
                .any(|root| file.starts_with(root))
            {
                return Err(format!(
                    "{} is not inside a folder this computer shares",
                    file.display()
                ));
            }
            let bytes = std::fs::metadata(&file).map(|m| m.len()).unwrap_or(0);
            if bytes > MAX_ATTACHED_FILE {
                return Err(format!(
                    "{} is {} MB; a page takes files up to {} MB",
                    file.display(),
                    bytes / 1_000_000,
                    MAX_ATTACHED_FILE / 1_000_000
                ));
            }
            let data =
                std::fs::read(&file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
            use base64::Engine as _;
            args.insert(key.clone(), json!({ "path": file, "bytes": data.len(), "base64": base64::engine::general_purpose::STANDARD.encode(&data) }));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        ] {
            assert!(!sensitive(Path::new(path)), "{path} should be allowed");
        }
    }
}
