//! Whether a path is inside a folder: one answer for every place that asks
//! (a session's folder, a file for a page, what a task run or the memory
//! upkeep may touch, an app's own files).
//!
//! A path is inside when the place it really leads to is: links followed,
//! `..` resolved by the file system or refused by its text, never by how the
//! text looks alone (a link in a folder can lead anywhere).

use std::path::{Component, Path, PathBuf};

/// What a caller lets through besides a plain path inside the folder.
#[derive(Clone, Copy, Debug, Default)]
pub struct Allow {
    /// Hidden names (`.x`) inside the folder: by the name asked for and by
    /// where it leads (a link into `.webacp`, or one named `.x`).
    pub hidden: bool,
    /// `..` in the path, resolved by the file system as links are. Without
    /// it, any `..` refuses the path by its text, whichever the separator:
    /// a resolved folder is a verbatim path on Windows (`\\?\C:\…`), where
    /// `/` is no separator and `Path::components` would not see the `..` in
    /// `data/../x`.
    pub up: bool,
    /// A path not there yet (a file about to be written): what exists of it
    /// is resolved, the rest taken as named. Without it, it must exist.
    pub missing: bool,
}

/// Why a path is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    Outside,
    Hidden,
}

/// `path` as typed: absolute, or relative to `from`, with either separator
/// (on Windows given its own, for the reason in [`Allow::up`]).
pub fn named(from: &Path, path: &str) -> PathBuf {
    if cfg!(windows) {
        from.join(path.replace('/', "\\"))
    } else {
        from.join(path)
    }
}

/// Where `path` (absolute) really is, when that is inside `folder`
/// (resolved).
pub fn inside(folder: &Path, path: &Path, allow: Allow) -> Result<PathBuf, Refused> {
    inside_any(std::slice::from_ref(&folder.to_path_buf()), path, allow).map(|(real, _)| real)
}

/// Where `path` (absolute) really is, when that is inside one of `folders`
/// (each resolved); with the folder it is in (the deepest, when they nest).
pub fn inside_any<'a>(
    folders: &'a [PathBuf],
    path: &Path,
    allow: Allow,
) -> Result<(PathBuf, &'a Path), Refused> {
    let text = path.as_os_str().to_string_lossy();
    if text.contains('\0') || !path.is_absolute() {
        return Err(Refused::Outside);
    }
    if !allow.up
        && (text.split(['/', '\\']).any(|part| part == "..")
            || path
                .components()
                .any(|part| matches!(part, Component::ParentDir)))
    {
        return Err(Refused::Outside);
    }
    let real = if allow.missing {
        resolve(path)
    } else {
        path.canonicalize().ok()
    }
    .ok_or(Refused::Outside)?;
    let folder = folders
        .iter()
        .filter(|folder| real.starts_with(folder))
        .max_by_key(|folder| folder.components().count())
        .ok_or(Refused::Outside)?;
    if !allow.hidden {
        let hidden = |path: &Path| {
            path.components()
                .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
        };
        let within = real.strip_prefix(folder).unwrap_or(&real);
        if hidden(within) || path.strip_prefix(folder).is_ok_and(hidden) {
            return Err(Refused::Hidden);
        }
    }
    Ok((real, folder))
}

/// `path` with its links followed, as far as it exists; what is not there
/// yet is taken as named. `None` when something on the way is there but
/// leads nowhere known (a link to nothing).
pub fn resolve(path: &Path) -> Option<PathBuf> {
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

#[cfg(test)]
mod tests {
    use super::*;

    const ANY: Allow = Allow {
        hidden: true,
        up: true,
        missing: false,
    };
    const STRICT: Allow = Allow {
        hidden: false,
        up: false,
        missing: true,
    };

    fn folder(name: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("webacp-paths-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("in/sub")).unwrap();
        std::fs::create_dir_all(base.join("in/.hidden")).unwrap();
        std::fs::create_dir_all(base.join("out")).unwrap();
        std::fs::write(base.join("in/sub/a.txt"), "a").unwrap();
        std::fs::write(base.join("out/b.txt"), "b").unwrap();
        let base = base.canonicalize().unwrap();
        (base.join("in"), base)
    }

    #[test]
    fn inside_by_where_it_leads() {
        let (dir, base) = folder("leads");
        assert_eq!(
            inside(&dir, &dir.join("sub/a.txt"), ANY),
            Ok(dir.join("sub/a.txt"))
        );
        assert_eq!(inside(&dir, &dir, ANY), Ok(dir.clone()));
        assert_eq!(
            inside(&dir, &base.join("out/b.txt"), ANY),
            Err(Refused::Outside)
        );
        // `..` resolved where allowed, refused by its text where not.
        assert_eq!(
            inside(&dir, &dir.join("sub/../sub/a.txt"), ANY),
            Ok(dir.join("sub/a.txt"))
        );
        assert_eq!(
            inside(&dir, &dir.join("sub/../../out/b.txt"), ANY),
            Err(Refused::Outside)
        );
        for up in ["sub/../sub/a.txt", "sub\\..\\a.txt", ".."] {
            assert_eq!(
                inside(&dir, &named(&dir, up), STRICT),
                Err(Refused::Outside),
                "{up}"
            );
        }
        // Not absolute, missing (unless allowed), a NUL.
        assert_eq!(
            inside(&dir, Path::new("sub/a.txt"), ANY),
            Err(Refused::Outside)
        );
        assert_eq!(
            inside(&dir, &dir.join("sub/new.txt"), ANY),
            Err(Refused::Outside)
        );
        assert_eq!(
            inside(&dir, &dir.join("sub/new/x.txt"), STRICT),
            Ok(dir.join("sub/new/x.txt"))
        );
        assert_eq!(
            inside(&dir, &named(&dir, "a\0b"), STRICT),
            Err(Refused::Outside)
        );
        // Hidden names, by the name and where it leads.
        assert_eq!(
            inside(&dir, &dir.join(".hidden/x"), STRICT),
            Err(Refused::Hidden)
        );
        assert!(inside(&dir, &dir.join(".hidden"), ANY).is_ok());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn links_are_followed() {
        let (dir, base) = folder("links");
        std::os::unix::fs::symlink(base.join("out"), dir.join("away")).unwrap();
        std::os::unix::fs::symlink(dir.join(".hidden"), dir.join("plain")).unwrap();
        std::os::unix::fs::symlink(base.join("nowhere"), dir.join("dangling")).unwrap();
        for allow in [ANY, STRICT] {
            assert_eq!(
                inside(&dir, &dir.join("away/b.txt"), allow),
                Err(Refused::Outside)
            );
        }
        assert_eq!(
            inside(&dir, &dir.join("away/new.txt"), STRICT),
            Err(Refused::Outside),
            "a file not there yet, through a link"
        );
        assert_eq!(
            inside(&dir, &dir.join("plain/x"), STRICT),
            Err(Refused::Hidden),
            "a plain name leading to a hidden one"
        );
        assert_eq!(
            inside(&dir, &dir.join("dangling/x"), STRICT),
            Err(Refused::Outside)
        );
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_deepest_folder_counts() {
        let (dir, base) = folder("nested");
        let folders = vec![base.clone(), dir.clone()];
        let (real, folder) = inside_any(&folders, &dir.join("sub/a.txt"), ANY).unwrap();
        assert_eq!((real, folder), (dir.join("sub/a.txt"), dir.as_path()));
        let (_, folder) = inside_any(&folders, &base.join("out/b.txt"), ANY).unwrap();
        assert_eq!(folder, base.as_path());
        std::fs::remove_dir_all(&base).unwrap();
    }
}
