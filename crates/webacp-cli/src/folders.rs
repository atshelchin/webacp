//! Folders, managed from the page: browse the shared folders to pick one
//! for a session (`_webacp/folders`), make a new one inside them, and share
//! more folders (`_webacp/roots/add` / `remove`, saved to `config.toml`)
//! unless the owner set `lock_roots`. So after the first install nobody has
//! to log in to the computer to work somewhere else.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::Config;
use crate::channel::{INVALID_PARAMS, POLICY_DENIED, inside_roots};

type Outcome = Result<Value, (i64, String)>;

/// Folders listed at most.
const MAX_LIST: usize = 1000;

/// `_webacp/folders {path?, hidden?}`: the subfolders of `path` (inside the
/// shared folders), or the shared folders themselves without `path`.
pub fn list(cfg: &Config, params: &Value) -> Outcome {
    let roots = cfg.roots();
    let Some(path) = params.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()) else {
        let folders: Vec<Value> = roots.iter().map(|r| entry(r)).collect();
        return Ok(json!({ "path": null, "parent": null, "folders": folders, "home": crate::home::home_dir() }));
    };
    let hidden = params.get("hidden").and_then(Value::as_bool).unwrap_or(false);
    let dir = inside(cfg, path)?;
    let mut folders: Vec<(String, PathBuf)> = std::fs::read_dir(&dir)
        .map_err(|e| (POLICY_DENIED, format!("cannot read {}: {e}", dir.display())))?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false) || e.path().is_dir())
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .filter(|(name, _)| hidden || !name.starts_with('.'))
        .collect();
    folders.sort_by_key(|(name, _)| name.to_lowercase());
    let truncated = folders.len() > MAX_LIST;
    folders.truncate(MAX_LIST);
    // The parent, while it is still inside a shared folder.
    let parent = dir.parent().filter(|p| roots.iter().any(|r| p.starts_with(r))).map(Path::to_path_buf);
    Ok(json!({
        "path": dir,
        "parent": parent,
        "folders": folders.iter().map(|(name, path)| json!({ "name": name, "path": path })).collect::<Vec<_>>(),
        "truncated": truncated,
    }))
}

/// `_webacp/folders/create {parent, name}` → the new folder.
pub fn create(cfg: &Config, params: &Value) -> Outcome {
    let parent = params.get("parent").and_then(Value::as_str).ok_or((INVALID_PARAMS, "`parent` is missing".to_string()))?;
    let name = params.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let bad = name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) || name.len() > 255;
    if bad {
        return Err((INVALID_PARAMS, format!("{name:?} is not a folder name")));
    }
    let dir = inside(cfg, parent)?.join(name);
    std::fs::create_dir(&dir).map_err(|e| (POLICY_DENIED, format!("cannot create {}: {e}", dir.display())))?;
    tracing::info!(folder = %dir.display(), "the page made a folder");
    Ok(entry(&dir))
}

/// `_webacp/roots/add {path}`: share another folder (`~` is the home folder).
pub fn add_root(cfg: &Config, params: &Value) -> Outcome {
    if cfg.lock_roots {
        return Err((POLICY_DENIED, "This computer's owner does not let pages add folders (`lock_roots`)".into()));
    }
    let typed = params.get("path").and_then(Value::as_str).unwrap_or("").trim();
    let path = expand(typed).ok_or((INVALID_PARAMS, format!("{typed:?} is not a full path (start it with / or ~)")))?;
    let dir = path.canonicalize().map_err(|_| (INVALID_PARAMS, format!("{} does not exist", path.display())))?;
    if !dir.is_dir() {
        return Err((INVALID_PARAMS, format!("{} is not a folder", dir.display())));
    }
    {
        let mut roots = cfg.roots.write().unwrap();
        if !roots.iter().any(|r| dir.starts_with(r)) {
            // A wider folder replaces the ones inside it.
            roots.retain(|r| !r.starts_with(&dir));
            roots.push(dir.clone());
        }
    }
    save(cfg)?;
    tracing::info!(folder = %dir.display(), "the page shared a folder");
    Ok(json!({ "roots": cfg.roots(), "added": dir }))
}

/// `_webacp/roots/remove {path}`: stop sharing a folder (not the last one).
pub fn remove_root(cfg: &Config, params: &Value) -> Outcome {
    if cfg.lock_roots {
        return Err((POLICY_DENIED, "This computer's owner does not let pages change folders (`lock_roots`)".into()));
    }
    let path = params.get("path").and_then(Value::as_str).unwrap_or("");
    {
        let mut roots = cfg.roots.write().unwrap();
        if roots.len() <= 1 {
            return Err((POLICY_DENIED, "This is the only shared folder".into()));
        }
        roots.retain(|r| r != Path::new(path));
    }
    save(cfg)?;
    Ok(json!({ "roots": cfg.roots() }))
}

fn inside(cfg: &Config, path: &str) -> Result<PathBuf, (i64, String)> {
    let path = expand(path).unwrap_or_else(|| PathBuf::from(path));
    inside_roots(&path, &cfg.roots()).ok_or_else(|| (POLICY_DENIED, format!("{} is not inside a shared folder", path.display())))
}

fn expand(typed: &str) -> Option<PathBuf> {
    if typed == "~" {
        return crate::home::home_dir();
    }
    if let Some(rest) = typed.strip_prefix("~/") {
        return crate::home::home_dir().map(|h| h.join(rest));
    }
    let path = PathBuf::from(typed);
    path.is_absolute().then_some(path)
}

fn entry(path: &Path) -> Value {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string());
    json!({ "name": name, "path": path })
}

fn save(cfg: &Config) -> Result<(), (i64, String)> {
    let failed = |e: anyhow::Error| (POLICY_DENIED, format!("cannot save the folders: {e:#}"));
    let mut config = cfg.home.config().map_err(failed)?;
    config.roots = cfg.roots();
    cfg.home.save_config(&config).map_err(failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_typed_by_people() {
        assert!(expand("relative/path").is_none());
        assert_eq!(expand("/tmp"), Some(PathBuf::from("/tmp")));
        if let Some(home) = crate::home::home_dir() {
            assert_eq!(expand("~"), Some(home.clone()));
            assert_eq!(expand("~/code"), Some(home.join("code")));
        }
    }
}
