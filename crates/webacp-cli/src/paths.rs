//! Whether a path is inside a folder: one answer for every place that asks
//! (a session's folder, a file for a page, what a task run or the memory
//! upkeep may touch, an app's own files).
//!
//! A path is inside when the place it really leads to is: links followed,
//! `..` resolved by the file system or refused by its text, never by how the
//! text looks alone (a link in a folder can lead anywhere).

use std::fs::OpenOptions;
use std::io::{self, Write as _};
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
    /// `data/../x`. A path still to be joined to a folder: [`inside_named`].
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
/// (on Windows given its own, for the reason in [`Allow::up`]). Joined to a
/// verbatim folder there, a `..` in it is worked out by the text, and gone.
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

/// As [`inside`], for a `path` as typed ([`named`]). Where `..` is not
/// allowed it is looked for before the path is joined: afterwards it may be
/// gone, and `data/../x` would pass for `x`.
pub fn inside_named(
    folder: &Path,
    from: &Path,
    path: &str,
    allow: Allow,
) -> Result<PathBuf, Refused> {
    if !allow.up && goes_up(path) {
        return Err(Refused::Outside);
    }
    inside(folder, &named(from, path), allow)
}

/// Whether a part of the path is `..`, by its text, with either separator.
fn goes_up(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| part == "..")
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
        && (goes_up(&text)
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
        // Also check the uncanonicalized suffix relative to `folder` (even when a
        // parent symlink like `/tmp` -> `/private/tmp` differs from `folder`).
        let via_hidden_link = path
            .strip_prefix(folder)
            .ok()
            .or_else(|| {
                let mut cur = path;
                while let Some(parent) = cur.parent() {
                    if parent.canonicalize().ok().as_deref() == Some(folder.as_path()) {
                        return path.strip_prefix(parent).ok();
                    }
                    cur = parent;
                }
                None
            })
            .is_some_and(hidden);
        if hidden(within) || via_hidden_link {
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

/// Replace an entry in a directory the caller has already checked.
/// The rename replaces the entry itself, never the target of a link.
pub fn replace(target: &Path, bytes: &[u8]) -> io::Result<()> {
    replace_with(target, bytes, OpenOptions::new())
}

/// As [`replace`], with the caller's creation mode (e.g. 0600 for private
/// files). Two writers can share a PID. Only clean up a file we created.
pub fn replace_with(target: &Path, bytes: &[u8], mut options: OpenOptions) -> io::Result<()> {
    let nonce = getrandom::u64().map_err(|e| io::Error::other(e.to_string()))?;
    let temp = target.with_file_name(format!(".webacp-{nonce:016x}.tmp"));
    // A pre-existing file or symlink must never be opened for writing or unlinked.
    let mut file = options.write(true).create_new(true).open(&temp)?;
    let written = file.write_all(bytes);
    drop(file);
    let result = written.and_then(|()| std::fs::rename(&temp, target));
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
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
                inside_named(&dir, &dir, up, STRICT),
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
            inside_named(&dir, &dir, "a\0b", STRICT),
            Err(Refused::Outside)
        );
        // As typed: either separator, relative or whole; `..` where allowed.
        let whole = format!("{}/sub/a.txt", dir.display());
        for path in ["sub/a.txt", "./sub/a.txt", &whole] {
            let real = Ok(dir.join("sub").join("a.txt"));
            assert_eq!(inside_named(&dir, &dir, path, STRICT), real, "{path}");
        }
        assert_eq!(
            inside_named(&dir, &dir, "sub/../sub/a.txt", ANY),
            Ok(dir.join("sub/a.txt"))
        );
        let up = format!("{}/sub/../sub/a.txt", dir.display());
        assert_eq!(inside_named(&dir, &dir, &up, STRICT), Err(Refused::Outside));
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
