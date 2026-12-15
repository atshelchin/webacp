//! Folders, managed from the page: browse the shared folders to pick one
//! for a session (`_webacp/folders`), make a new one inside them, and share
//! more folders (`_webacp/roots/add` / `remove`, saved to `config.toml`)
//! unless the owner set `lock_roots`. So after the first install nobody has
//! to log in to the computer to work somewhere else.
//!
//! To pick a folder to share, a page may also look at the folder names of
//! the whole computer (`_webacp/browse`): names only, never files, and not
//! at all with `lock_roots`.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::{INVALID_PARAMS, POLICY_DENIED, Refusal, inside_roots};
use crate::config::Config;

type Outcome = Result<Value, Refusal>;

/// Folders listed at most.
const MAX_LIST: usize = 1000;

/// `_webacp/folders {path?, hidden?}`: the subfolders of `path` (inside the
/// shared folders), or the shared folders themselves without `path`.
pub fn list(cfg: &Config, params: &Value) -> Outcome {
    let roots = cfg.roots();
    let Some(path) = typed_path(params) else {
        let folders: Vec<Value> = roots.iter().map(|r| entry(r)).collect();
        return Ok(
            json!({ "path": null, "parent": null, "folders": folders, "home": crate::device::home::home_dir() }),
        );
    };
    let dir = inside(cfg, path)?;
    children(&dir, params, &roots, false)
}

/// `_webacp/browse {path?, hidden?}`: folders anywhere on this computer, to
/// choose one to share. Without `path`: the places to start from (home,
/// other disks). Each folder says whether it is already shared.
pub fn browse(cfg: &Config, params: &Value) -> Outcome {
    may_share(cfg)?;
    let roots = cfg.roots();
    let shared = |p: &Path| roots.iter().any(|r| p.starts_with(r));
    let Some(typed) = typed_path(params) else {
        let mut places: Vec<Value> = Vec::new();
        if let Some(home) = crate::device::home::home_dir() {
            places.push(
                json!({ "name": "Home", "path": home, "shared": shared(&home), "kind": "home" }),
            );
        }
        for place in other_places() {
            places.push(json!({ "name": place.0, "path": place.1, "shared": shared(&place.1), "kind": "disk" }));
        }
        return Ok(json!({ "path": null, "parent": null, "folders": places }));
    };
    let path = expand(typed).ok_or((INVALID_PARAMS, format!("{typed:?} is not a full path")))?;
    let dir = path
        .canonicalize()
        .map_err(|_| (INVALID_PARAMS, format!("{} does not exist", path.display())))?;
    children(&dir, params, &roots, true)
}

fn typed_path(params: &Value) -> Option<&str> {
    params["path"].as_str().filter(|p| !p.is_empty())
}

/// Both listings sort and truncate the same way. Only the share picker
/// marks shared paths and may show a parent outside the shared roots.
fn children(dir: &Path, params: &Value, roots: &[PathBuf], browse: bool) -> Outcome {
    let shared = |p: &Path| roots.iter().any(|r| p.starts_with(r));
    let hidden = params["hidden"] == true;
    let mut folders: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| (POLICY_DENIED, format!("cannot read {}: {e}", dir.display())))?
        .filter_map(Result::ok)
        .filter_map(|e| {
            let path = e.path();
            let name = path.file_name()?.to_string_lossy();
            if !hidden && (name.starts_with('.') || browse && SKIP.contains(&name.as_ref())) {
                return None;
            }
            let direct = !browse && e.file_type().is_ok_and(|t| t.is_dir());
            if !direct && !path.is_dir() {
                return None;
            }
            Some((name.into_owned(), path))
        })
        .collect();
    folders.sort_by_cached_key(|(name, _)| name.to_lowercase());
    let truncated = folders.len() > MAX_LIST;
    folders.truncate(MAX_LIST);
    let parent = dir.parent().filter(|p| browse || shared(p));
    let mut result = json!({ "path": dir, "parent": parent, "truncated": truncated });
    if browse {
        result["shared"] = json!(shared(dir));
    }
    result["folders"] = Value::Array(
        folders
            .into_iter()
            .map(|(name, path)| {
                let mut child = json!({ "name": name, "path": path });
                if browse {
                    child["shared"] = json!(shared(&path));
                }
                child
            })
            .collect(),
    );
    Ok(result)
}

/// System folders nobody shares with an agent.
const SKIP: &[&str] = &[
    "node_modules",
    "$RECYCLE.BIN",
    "System Volume Information",
    "Library",
    "AppData",
];

/// Other disks and mount points: (name, path).
fn other_places() -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    let mounts: &[&str] = if cfg!(target_os = "macos") {
        &["/Volumes"]
    } else if cfg!(windows) {
        &[]
    } else {
        &["/mnt", "/media", "/srv"]
    };
    for base in mounts {
        if let Ok(entries) = std::fs::read_dir(base) {
            for entry in entries.flatten() {
                let path = entry.path();
                // macOS lists the startup disk in /Volumes as a link to /.
                let is_root = path
                    .canonicalize()
                    .map(|p| p == Path::new("/"))
                    .unwrap_or(false);
                if path.is_dir() && !is_root {
                    out.push((entry.file_name().to_string_lossy().into_owned(), path));
                }
            }
        }
    }
    if cfg!(windows) {
        for letter in b'C'..=b'Z' {
            let drive = PathBuf::from(format!("{}:\\", letter as char));
            if drive.is_dir() {
                out.push((format!("{}:", letter as char), drive));
            }
        }
    } else {
        out.push(("Computer".to_string(), PathBuf::from("/")));
    }
    out
}

/// `_webacp/folders/create {parent, name}` → the new folder.
pub fn create(cfg: &Config, params: &Value) -> Outcome {
    let parent = params
        .get("parent")
        .and_then(Value::as_str)
        .ok_or((INVALID_PARAMS, "`parent` is missing".to_string()))?;
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let bad = name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', '\0'])
        || name.len() > 255;
    if bad {
        return Err((INVALID_PARAMS, format!("{name:?} is not a folder name")));
    }
    let dir = inside(cfg, parent)?.join(name);
    std::fs::create_dir(&dir).map_err(|e| {
        (
            POLICY_DENIED,
            format!("cannot create {}: {e}", dir.display()),
        )
    })?;
    tracing::info!(folder = %dir.display(), "the page made a folder");
    Ok(entry(&dir))
}

fn may_share(cfg: &Config) -> Result<(), Refusal> {
    if cfg.lock_roots {
        return Err((
            POLICY_DENIED,
            "This computer's owner does not let pages add folders (`lock_roots`)".into(),
        ));
    }
    Ok(())
}

/// `_webacp/roots/add {path}`: share another folder (`~` is the home folder).
pub fn add_root(cfg: &Config, params: &Value) -> Outcome {
    may_share(cfg)?;
    let typed = params
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let path = expand(typed).ok_or((
        INVALID_PARAMS,
        format!("{typed:?} is not a full path (start it with / or ~)"),
    ))?;
    let dir = path
        .canonicalize()
        .map_err(|_| (INVALID_PARAMS, format!("{} does not exist", path.display())))?;
    if !dir.is_dir() {
        return Err((INVALID_PARAMS, format!("{} is not a folder", dir.display())));
    }
    // A whole disk is too much to hand an agent.
    if dir.parent().is_none() {
        return Err((
            POLICY_DENIED,
            format!(
                "{} is a whole disk: share a folder inside it",
                dir.display()
            ),
        ));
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
        return Err((
            POLICY_DENIED,
            "This computer's owner does not let pages change folders (`lock_roots`)".into(),
        ));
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
    inside_roots(&path, &cfg.roots()).ok_or_else(|| {
        (
            POLICY_DENIED,
            format!("{} is not inside a shared folder", path.display()),
        )
    })
}

fn expand(typed: &str) -> Option<PathBuf> {
    if typed == "~" {
        return crate::device::home::home_dir();
    }
    if let Some(rest) = typed.strip_prefix("~/") {
        return crate::device::home::home_dir().map(|h| h.join(rest));
    }
    let path = PathBuf::from(typed);
    path.is_absolute().then_some(path)
}

fn entry(path: &Path) -> Value {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string());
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

    #[cfg(unix)]
    #[test]
    fn only_the_share_picker_can_browse_above_the_shared_root() {
        let mut device = super::super::harness::Device::new("folder-views");
        let cfg = std::sync::Arc::get_mut(&mut device.cfg).unwrap();
        let root = cfg.roots().remove(0);
        for dir in ["Beta", "alpha", ".cache", "node_modules"] {
            std::fs::create_dir(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("file"), "").unwrap();
        let params = json!({ "path": root });
        let inside = list(cfg, &params).unwrap();
        assert_eq!(inside["parent"], Value::Null);
        assert_eq!(
            inside["folders"],
            json!([
                entry(&root.join("alpha")),
                entry(&root.join("Beta")),
                entry(&root.join("node_modules"))
            ])
        );
        let picker = browse(cfg, &params).unwrap();
        assert_eq!(picker["parent"], json!(root.parent()));
        assert_eq!(picker["folders"].as_array().unwrap().len(), 2);
        assert_eq!(picker["folders"][0]["shared"], true);
        let all = browse(cfg, &json!({"path":root,"hidden":true})).unwrap();
        assert_eq!(all["folders"].as_array().unwrap().len(), 4);
        cfg.lock_roots = true;
        assert!(browse(cfg, &params).is_err());
        assert_eq!(list(cfg, &params).unwrap(), inside);
    }

    #[test]
    fn paths_typed_by_people() {
        assert!(expand("relative/path").is_none());
        // A full path on this system (on Windows "/tmp" is not one).
        let full = if cfg!(windows) { "C:\\tmp" } else { "/tmp" };
        assert_eq!(expand(full), Some(PathBuf::from(full)));
        if let Some(home) = crate::device::home::home_dir() {
            assert_eq!(expand("~"), Some(home.clone()));
            assert_eq!(expand("~/code"), Some(home.join("code")));
        }
    }
}
