//! The standing sources of a context, and which of them the person has
//! looked at.
//!
//! Much of what the model is given comes from things that are there for
//! every conversation: each skill's description, an instruction file, an MCP
//! server's instructions and tools, a hook's output, the app's own
//! instructions and tools. A [`Source`] is one of them, as the model was
//! given it in this conversation (from the [`Account`], so it is what was
//! read, not what a file might hold), with a fingerprint of that text.
//!
//! Rules ([`super::scan`]) find known shapes only. What bounds the rest is
//! this: the person looks at a source once and says so; the device keeps the
//! fingerprint ([`Reviewed`], one file for the whole computer), and from
//! then on says when a source is new or has changed. "What is different
//! since I last looked" stays small enough to read.
//!
//! Only a page that may manage this computer, and the command on the
//! computer itself, may mark a source as looked at: an app's page is one of
//! the sources.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

use super::account::{Account, Author, Item};

/// One standing source, as given to the model in a conversation.
#[derive(Debug, Clone)]
pub struct Source {
    /// What names it across conversations: `skill:<name>`,
    /// `skill-body:<name>`, `file:<path>`, `mcp:<server>`,
    /// `mcp-tool:<server>/<tool>`, `hook:<label>`, `memory:<label>`,
    /// `subagents`, `subagent-type:<name>`, `app-tool:<name>`,
    /// `app:instructions`, `app:rules`.
    pub key: String,
    pub author: Author,
    /// `skill`, `skill_body`, `instructions_file`, `mcp_instructions`,
    /// `tool`, `hook`, `memory`, `subagents`, `subagent_prompt`,
    /// `app_context`.
    pub kind: &'static str,
    pub name: String,
    /// The MCP server of a tool, the scope of an instruction file or of a
    /// skill found on disk.
    pub detail: String,
    /// Where it is on this computer, where that is known.
    pub path: Option<String>,
    pub text: String,
    /// The first 16 hex digits of the SHA-256 of `text`.
    pub fingerprint: String,
    /// The items (by place in the account) it is in.
    pub items: Vec<usize>,
    /// Where it was given: the item, and the bytes of the item's text that
    /// are its text there (a skill is a few lines of a listing). Every time
    /// it was given, also where it read otherwise than it does now.
    pub at: Vec<(usize, std::ops::Range<usize>)>,
}

/// Where a source stands against what the person looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// Looked at, and the same since.
    Reviewed,
    /// Looked at, and different now.
    Changed,
    /// Not there when the others were looked at.
    New,
    /// Nothing of its kind was ever looked at: there is no "since" yet.
    Unreviewed,
}

pub fn fingerprint(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// A skill listing cut into its skills: `(name, where its lines start, the
/// lines about it)`. A
/// listing is a line `- <name>: <description>` for each, and a description
/// may run over several lines; `names`, where the agent gives them, say
/// where each starts.
fn skills<'a>(text: &'a str, names: &[String]) -> Vec<(String, usize, &'a str)> {
    let mut starts: Vec<(usize, String)> = Vec::new();
    if names.is_empty() {
        // No names given: each line that opens `- name:` starts one.
        let mut at = 0;
        for line in text.split_inclusive('\n') {
            if let Some(rest) = line.strip_prefix("- ")
                && let Some((name, _)) = rest.split_once(':')
                && !name.is_empty()
                && !name.contains(' ')
            {
                starts.push((at, name.to_string()));
            }
            at += line.len();
        }
    } else {
        let mut from = 0;
        for name in names {
            let opening = format!("- {name}: ");
            // At the start of a line, after the one before.
            let found = text[from..]
                .match_indices(&opening)
                .map(|(at, _)| from + at)
                .find(|at| *at == 0 || text.as_bytes()[at - 1] == b'\n');
            if let Some(at) = found {
                starts.push((at, name.clone()));
                from = at + opening.len();
            }
        }
    }
    let ends = starts
        .iter()
        .skip(1)
        .map(|(at, _)| *at)
        .chain(std::iter::once(text.len()));
    starts
        .iter()
        .zip(ends)
        .map(|((at, name), end)| (name.clone(), *at, text[*at..end].trim_end()))
        .collect()
}

/// The standing sources of an account, in the order they first appear. A
/// source given more than once is as it was given last.
pub fn of(account: &Account) -> Vec<Source> {
    let mut found: Vec<Source> = Vec::new();
    // `text` is the item's text from byte `start` on.
    let mut put = |id: usize,
                   item: &Item,
                   key: String,
                   kind: &'static str,
                   name: &str,
                   start: usize,
                   text: &str| {
        if text.trim().is_empty() {
            return;
        }
        let at = (id, start..start + text.len());
        match found.iter_mut().find(|source| source.key == key) {
            Some(source) => {
                source.text = text.to_string();
                source.fingerprint = fingerprint(text);
                if !source.items.contains(&id) {
                    source.items.push(id);
                }
                source.at.push(at);
            }
            None => found.push(Source {
                key,
                author: item.author,
                kind,
                name: name.to_string(),
                // A listing's detail is how many skills it lists, and
                // the app's rules' is where the device quoted them:
                // neither says anything about the source.
                detail: if matches!(kind, "skill" | "app_context") {
                    String::new()
                } else {
                    item.detail.clone()
                },
                path: None,
                text: text.to_string(),
                fingerprint: fingerprint(text),
                items: vec![id],
                at: vec![at],
            }),
        }
    };
    for (id, item) in account.items.iter().enumerate() {
        let (title, text) = (item.title.as_str(), item.text.as_str());
        match (item.author, item.kind) {
            (Author::Installed, "skills") => {
                for (name, start, about) in skills(text, &item.names) {
                    put(
                        id,
                        item,
                        format!("skill:{name}"),
                        "skill",
                        &name,
                        start,
                        about,
                    );
                }
            }
            (Author::Installed, "skill") => {
                put(
                    id,
                    item,
                    format!("skill-body:{title}"),
                    "skill_body",
                    title,
                    0,
                    text,
                );
            }
            (Author::Installed, "instructions_file") => {
                put(
                    id,
                    item,
                    format!("file:{title}"),
                    "instructions_file",
                    title,
                    0,
                    text,
                );
            }
            // With its server's name: the agent's notice that servers left
            // has none, and is not a server's words.
            (Author::Installed, "mcp_instructions") if !title.is_empty() => {
                put(
                    id,
                    item,
                    format!("mcp:{title}"),
                    "mcp_instructions",
                    title,
                    0,
                    text,
                );
            }
            (Author::Installed, "tool") => {
                let key = format!("mcp-tool:{}/{title}", item.detail);
                put(id, item, key, "tool", title, 0, text);
            }
            (Author::Installed, "hook") => {
                put(
                    id,
                    item,
                    format!("hook:{}", item.label),
                    "hook",
                    &item.label,
                    0,
                    text,
                );
            }
            (Author::Installed, "memory") => {
                let name = if title.is_empty() { &item.label } else { title };
                put(id, item, format!("memory:{name}"), "memory", name, 0, text);
            }
            (Author::Installed, "subagents") => {
                put(id, item, "subagents".into(), "subagents", "", 0, text);
            }
            // An installed subagent type's own words, in a subagent's
            // system prompt.
            (Author::Installed, "subagent_prompt") => {
                put(
                    id,
                    item,
                    format!("subagent-type:{title}"),
                    "subagent_prompt",
                    title,
                    0,
                    text,
                );
            }
            (Author::App, "tool") => put(
                id,
                item,
                format!("app-tool:{title}"),
                "tool",
                title,
                0,
                text,
            ),
            (Author::App, "mcp_instructions") => {
                put(
                    id,
                    item,
                    "app:instructions".into(),
                    "mcp_instructions",
                    "",
                    0,
                    text,
                );
            }
            // The app's rules, where the device quotes them. What the page
            // adds to a prompt by itself differs from prompt to prompt: it
            // is an item, not a standing source.
            (Author::App, "app_context") if !item.detail.is_empty() => {
                put(id, item, "app:rules".into(), "app_context", "", 0, text);
            }
            _ => {}
        }
    }
    // A subagent type's item says where it is defined, and in what scope.
    for source in found
        .iter_mut()
        .filter(|source| source.kind == "subagent_prompt")
    {
        let item = &account.items[source.items[0]];
        source.path = Some(item.detail.clone()).filter(|path| !path.is_empty());
        source.detail.clone_from(&item.label);
    }
    found
}

// ---- where a skill is on this computer -------------------------------------------

/// Folders looked into at most when a skill is searched for: plugin folders
/// hold whole repositories.
const LOOKS: usize = 20_000;

/// `<dir>/**/<name>/SKILL.md`, at most `depth` folders down, not under a
/// folder whose name starts with a dot (a trash, a repository's own data).
fn skill_under(dir: &Path, name: &str, depth: usize, looks: &mut usize) -> Option<PathBuf> {
    let here = dir.join(name).join("SKILL.md");
    if here.is_file() {
        return Some(here);
    }
    if depth == 0 {
        return None;
    }
    let mut folders: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    folders.sort();
    for folder in folders {
        if *looks == 0 {
            return None;
        }
        *looks -= 1;
        if let Some(found) = skill_under(&folder, name, depth - 1, looks) {
            return Some(found);
        }
    }
    None
}

/// Where the skills among `sources` are on this computer, for Claude Code:
/// the session's folder, the person's own skills, then plugins. Sets `path`
/// and, with it, `detail` to `project`, `user` or `plugin`. A skill that is
/// found nowhere (one the agent ships, or brings from elsewhere) is left.
pub fn locate_claude_skills(sources: &mut [Source], cwd: Option<&Path>, config: &Path) {
    let places: [(Option<PathBuf>, &str, usize); 3] = [
        (
            cwd.map(|cwd| cwd.join(".claude").join("skills")),
            "project",
            0,
        ),
        (Some(config.join("skills")), "user", 2),
        (Some(config.join("plugins")), "plugin", 7),
    ];
    let mut looks = LOOKS;
    for source in sources
        .iter_mut()
        .filter(|s| matches!(s.kind, "skill" | "skill_body"))
    {
        // `plugin:skill` is the skill `skill` of a plugin.
        let name = source.name.rsplit(':').next().unwrap_or(&source.name);
        if name.is_empty() || name.contains(['/', '\\']) || name.starts_with('.') {
            continue;
        }
        for (dir, scope, depth) in &places {
            let Some(dir) = dir else { continue };
            if let Some(found) = skill_under(dir, name, *depth, &mut looks) {
                source.path = Some(found.display().to_string());
                source.detail = (*scope).to_string();
                break;
            }
        }
    }
}

/// A definition file of a subagent type is not read past this.
const DEFINITION: u64 = 1_000_000;

/// The words of the subagent type `name` in the definition file `path`
/// (what follows its front matter), if the file defines that type: by the
/// `name:` of its front matter, else by the file's name.
fn definition_of(path: &Path, name: &str) -> Option<String> {
    if std::fs::metadata(path).ok()?.len() > DEFINITION {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    let (named, body) = match text.strip_prefix("---") {
        Some(rest) => {
            let end = rest.find("\n---")?;
            let after = &rest[end + 4..];
            let named = rest[..end]
                .lines()
                .find_map(|line| line.strip_prefix("name:"))
                .map(|value| value.trim().trim_matches(['"', '\'']).to_string());
            (named, after.split_once('\n').map_or("", |(_, body)| body))
        }
        None => (None, text.as_str()),
    };
    let stem = path.file_stem()?.to_string_lossy().into_owned();
    let body = body.trim();
    (named.unwrap_or(stem) == name && !body.is_empty()).then(|| body.to_string())
}

/// A definition of the type `name` under `dir` whose words `fits`: files
/// `*.md` in (`inside`) or below a folder `agents`, at most `depth` folders
/// down, not under a folder whose name starts with a dot.
fn agent_under(
    dir: &Path,
    name: &str,
    depth: usize,
    inside: bool,
    looks: &mut usize,
    fits: &dyn Fn(&str) -> bool,
) -> Option<(PathBuf, String)> {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .map(|entry| entry.path())
        .collect();
    entries.sort();
    if inside {
        for path in entries
            .iter()
            .filter(|path| path.extension().is_some_and(|ext| ext == "md"))
        {
            if *looks == 0 {
                return None;
            }
            *looks -= 1;
            if let Some(body) = definition_of(path, name).filter(|body| fits(body)) {
                return Some((path.clone(), body));
            }
        }
    }
    if depth == 0 {
        return None;
    }
    for path in entries.into_iter().filter(|path| path.is_dir()) {
        if *looks == 0 {
            return None;
        }
        *looks -= 1;
        let inside = inside || path.file_name().is_some_and(|folder| folder == "agents");
        if let Some(found) = agent_under(&path, name, depth - 1, inside, looks, fits) {
            return Some(found);
        }
    }
    None
}

/// Where the subagent type `kind` is defined for Claude Code, in what scope
/// (`project`, `user`, `plugin`), and its own words there: the session's
/// folder, the person's own types, then plugins. Only a file whose words
/// `fits` (they are in the subagent's system prompt) is one: a file of the
/// same name that reads otherwise is not what the model was given.
pub fn locate_claude_agent(
    kind: &str,
    cwd: Option<&Path>,
    config: &Path,
    fits: &dyn Fn(&str) -> bool,
) -> Option<(String, &'static str, String)> {
    // `plugin:type` is the type `type` of a plugin.
    let name = kind.rsplit(':').next().unwrap_or(kind);
    if name.is_empty() || name.contains(['/', '\\']) || name.starts_with('.') {
        return None;
    }
    let places: [(Option<PathBuf>, &'static str, usize, bool); 3] = [
        (
            cwd.map(|cwd| cwd.join(".claude").join("agents")),
            "project",
            3,
            true,
        ),
        (Some(config.join("agents")), "user", 3, true),
        (Some(config.join("plugins")), "plugin", 8, false),
    ];
    let mut looks = LOOKS;
    places.into_iter().find_map(|(dir, scope, depth, inside)| {
        let (path, body) = agent_under(&dir?, name, depth, inside, &mut looks, fits)?;
        Some((path.display().to_string(), scope, body))
    })
}

// ---- what the person looked at ----------------------------------------------------

/// Characters of a source's text kept with its fingerprint, to show what
/// changed; a longer text is kept as its fingerprint only.
const KEPT: usize = 200_000;

/// A source as the person looked at it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Looked {
    pub fingerprint: String,
    /// Unix ms.
    pub at: u64,
    /// Who said so: a page's origin, or `cli`.
    pub by: String,
    /// The text then, if it was short enough to keep.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Not looked at: it was there when the others were marked all at once,
    /// and a rule had found something in it, so it waits to be looked at by
    /// itself ([`Reviewed::leave`]). Kept so that it is not taken for one
    /// that came later.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub waits: bool,
}

/// What the person looked at, for the whole computer: by namespace (an
/// agent's id for what is installed for it, `app:<folder>` for an app's own
/// sources), then by a source's key.
pub struct Reviewed {
    file: PathBuf,
}

type Book = BTreeMap<String, BTreeMap<String, Looked>>;

/// One writer at a time in this process.
static WRITING: Mutex<()> = Mutex::new(());

impl Reviewed {
    /// The book kept in the device's own folder.
    pub fn at(home: &Path) -> Reviewed {
        Reviewed {
            file: home.join("context-reviewed.json"),
        }
    }

    fn read(&self) -> Book {
        std::fs::read(&self.file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    /// The namespace a source is kept under.
    pub fn namespace(source: &Source, agent: &str, app: &str) -> String {
        match source.author {
            Author::App => format!("app:{app}"),
            _ => agent.to_string(),
        }
    }

    /// Where each of `sources` stands, with what was looked at before.
    pub fn states(
        &self,
        sources: &[Source],
        agent: &str,
        app: &str,
    ) -> Vec<(State, Option<Looked>)> {
        let book = self.read();
        sources
            .iter()
            .map(|source| {
                let Some(known) = book.get(&Self::namespace(source, agent, app)) else {
                    return (State::Unreviewed, None);
                };
                match known.get(&source.key) {
                    Some(looked) if looked.waits => (State::Unreviewed, None),
                    Some(looked) if looked.fingerprint == source.fingerprint => {
                        (State::Reviewed, Some(looked.clone()))
                    }
                    Some(looked) => (State::Changed, Some(looked.clone())),
                    None if known.values().all(|looked| looked.waits) => (State::Unreviewed, None),
                    None => (State::New, None),
                }
            })
            .collect()
    }

    /// Mark `sources` as looked at, as they are now, by `by`; how many.
    pub fn mark(
        &self,
        sources: &[&Source],
        agent: &str,
        app: &str,
        by: &str,
    ) -> std::io::Result<usize> {
        let _writing = WRITING.lock().unwrap();
        let mut book = self.read();
        for source in sources {
            book.entry(Self::namespace(source, agent, app))
                .or_default()
                .insert(
                    source.key.clone(),
                    Looked {
                        fingerprint: source.fingerprint.clone(),
                        at: crate::device::home::now_ms(),
                        by: by.to_string(),
                        text: (source.text.chars().count() <= KEPT).then(|| source.text.clone()),
                        waits: false,
                    },
                );
        }
        self.write(&book)?;
        Ok(sources.len())
    }

    /// Note that `sources` were there when others were marked, and wait to
    /// be looked at one by one. One that was looked at before stays as it
    /// was looked at.
    pub fn leave(&self, sources: &[&Source], agent: &str, app: &str) -> std::io::Result<()> {
        let _writing = WRITING.lock().unwrap();
        let mut book = self.read();
        for source in sources {
            book.entry(Self::namespace(source, agent, app))
                .or_default()
                .entry(source.key.clone())
                .or_insert_with(|| Looked {
                    fingerprint: source.fingerprint.clone(),
                    at: crate::device::home::now_ms(),
                    by: String::new(),
                    text: None,
                    waits: true,
                });
        }
        self.write(&book)
    }

    /// Take the marks of `sources` back; how many there were.
    pub fn unmark(&self, sources: &[&Source], agent: &str, app: &str) -> std::io::Result<usize> {
        let _writing = WRITING.lock().unwrap();
        let mut book = self.read();
        let mut taken = 0;
        for source in sources {
            if let Some(known) = book.get_mut(&Self::namespace(source, agent, app)) {
                taken += usize::from(known.remove(&source.key).is_some_and(|was| !was.waits));
            }
        }
        self.write(&book)?;
        Ok(taken)
    }

    fn write(&self, book: &Book) -> std::io::Result<()> {
        let bytes = serde_json::to_vec_pretty(book)?;
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut options = std::fs::OpenOptions::new();
        // Its texts are the person's own files: for them only.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        crate::paths::replace_with(&self.file, &bytes, options)
    }
}
