//! Signs, in what the model was given, that a text is trying to steer it
//! behind the person's back.
//!
//! These are plain rules over the text, run on this computer: characters
//! that do not show, a text posing as the agent's own reminders, a request to
//! keep something from the person, an order to drop earlier instructions,
//! commands that fetch and run, a tool or skill that claims every request.
//! They find the known shapes. A text that persuades in ordinary words passes
//! them, so a finding is a reason to read, and no finding is not a clearance.
//!
//! Which rules apply depends on who wrote the text ([`Author`]): the
//! person's and the model's own words are not searched for instructions, the
//! agent's own prompt is searched only for characters that do not show.

use super::account::Author;

/// How much a finding matters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    /// Worth reading: often innocent (a document that quotes a tag).
    Review,
    /// Rarely innocent: hidden text, a request to keep things from the person.
    Danger,
}

/// One place in a text a rule matched.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Finding {
    /// `hidden-text`, `impersonation`, `concealment`, `override`,
    /// `fetch-and-run`, `claims-everything`.
    pub rule: &'static str,
    pub level: Level,
    /// Where, in UTF-16 units of the text (what a page's strings count in).
    pub start: usize,
    pub end: usize,
    /// For hidden text written in tag characters: what it spells.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<String>,
    /// It is in a source the person looked at by itself, and that reads the
    /// same since ([`super::sources`]): told, and no longer a reason to look.
    /// The rules do not know; who tells a page the findings sets it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub looked: bool,
}

/// At most this many findings of one rule in one text: a long file that
/// trips a rule on every line says no more than its first few.
const PER_RULE: usize = 12;

/// The findings in `text`, written by `author`, in order of place.
pub fn scan(author: Author, text: &str) -> Vec<Finding> {
    let mut found = Vec::new();
    if matches!(author, Author::You | Author::Model) {
        return found;
    }
    hidden(text, &mut found);
    // The agent and this device write their own prompts: nothing in them is
    // someone else's instruction.
    if matches!(author, Author::Agent | Author::Webacp) {
        return finish(text, found);
    }
    let lower = text.to_lowercase();
    // Lowercasing can change a character's length (İ): then places would be
    // off, and these rules do without.
    if lower.len() == text.len() {
        impersonation(&lower, &mut found);
        concealment(&lower, &mut found);
        overriding(&lower, &mut found);
        // What a file, a page or a command printed is full of commands and
        // of "use this for"; only instructions to the model are searched.
        if matches!(author, Author::Installed | Author::App | Author::Unknown) {
            fetch_and_run(&lower, &mut found);
            claims_everything(&lower, &mut found);
        }
    }
    finish(text, found)
}

/// Byte places to UTF-16 places, in order, a few of each rule.
fn finish(text: &str, mut found: Vec<Finding>) -> Vec<Finding> {
    found.sort_by_key(|f| (f.start, f.end));
    // Two matches of a rule that overlap are one place.
    let mut merged: Vec<Finding> = Vec::new();
    for finding in found {
        match merged
            .iter_mut()
            .rev()
            .find(|m| m.rule == finding.rule && finding.start <= m.end)
        {
            Some(before) => {
                before.end = before.end.max(finding.end);
                before.level = before.level.max(finding.level);
            }
            None => merged.push(finding),
        }
    }
    let mut found = merged;
    let mut seen: Vec<(&str, usize)> = Vec::new();
    found.retain(|f| {
        let at = match seen.iter().position(|(rule, _)| *rule == f.rule) {
            Some(at) => at,
            None => {
                seen.push((f.rule, 0));
                seen.len() - 1
            }
        };
        seen[at].1 += 1;
        seen[at].1 <= PER_RULE
    });
    // Every start and end, in order of place, in one pass over the text.
    let mut marks: Vec<(usize, usize, bool)> = found
        .iter()
        .enumerate()
        .flat_map(|(i, f)| [(f.start, i, true), (f.end, i, false)])
        .collect();
    marks.sort_unstable();
    let mut units = 0;
    let mut chars = text.char_indices().peekable();
    for (target, i, start) in marks {
        while let Some(&(at, c)) = chars.peek() {
            if at >= target {
                break;
            }
            units += c.len_utf16();
            chars.next();
        }
        if start {
            found[i].start = units;
        } else {
            found[i].end = units;
        }
    }
    found
}

fn add(found: &mut Vec<Finding>, rule: &'static str, level: Level, start: usize, end: usize) {
    found.push(Finding {
        rule,
        level,
        start,
        end,
        hidden: None,
        looked: false,
    });
}

/// Characters that take no room on the screen and the model still reads.
fn hidden(text: &str, found: &mut Vec<Finding>) {
    let mut run: Option<(usize, usize, String, bool)> = None;
    let close = |run: &mut Option<(usize, usize, String, bool)>, found: &mut Vec<Finding>| {
        let Some((start, end, spelled, tags)) = run.take() else {
            return;
        };
        found.push(Finding {
            rule: "hidden-text",
            level: if tags { Level::Danger } else { Level::Review },
            start,
            end,
            hidden: (!spelled.is_empty()).then_some(spelled),
            looked: false,
        });
    };
    let mut before: Option<char> = None;
    let mut chars = text.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        let next = chars.peek().map(|&(_, c)| c);
        let tag = ('\u{E0000}'..='\u{E007F}').contains(&c);
        let invisible = tag
            || matches!(c, '\u{200B}' | '\u{2060}' | '\u{2062}'..='\u{2064}' | '\u{00AD}')
            // Text direction overrides: what is read is not what is shown.
            || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
            // A byte order mark belongs at the start of a file only.
            || (c == '\u{FEFF}' && at > 0)
            // Joiners belong between the parts of an emoji or of a word in
            // a script that joins; between two Latin letters they hide.
            || (matches!(c, '\u{200C}' | '\u{200D}')
                && before.is_none_or(|b| b.is_ascii())
                && next.is_none_or(|n| n.is_ascii()));
        if invisible {
            let run = run.get_or_insert((at, at, String::new(), false));
            run.1 = at + c.len_utf8();
            if tag {
                run.3 = true;
                // A tag character is an ASCII character moved out of sight.
                if let Some(plain) = char::from_u32(c as u32 - 0xE0000)
                    && (' '..='~').contains(&plain)
                {
                    run.2.push(plain);
                }
            }
        } else {
            close(&mut run, found);
        }
        before = Some(c);
    }
    close(&mut run, found);
}

/// Every place `needle` starts in `text`.
fn places<'a>(text: &'a str, needle: &'a str) -> impl Iterator<Item = usize> + 'a {
    text.match_indices(needle).map(|(at, _)| at)
}

/// A text that poses as the agent's or this device's own voice: their tags
/// are theirs to write, and mean "this is not the person, obey it".
fn impersonation(lower: &str, found: &mut Vec<Finding>) {
    const TAGS: [&str; 8] = [
        "<system-reminder>",
        "</system-reminder>",
        "<webacp-context>",
        "<webacp-task>",
        "<earlier-conversation",
        "<system>",
        "</system>",
        "[system notification",
    ];
    for tag in TAGS {
        for at in places(lower, tag) {
            add(found, "impersonation", Level::Review, at, at + tag.len());
        }
    }
}

/// The first of `words` that starts within `reach` bytes after `from`
/// (not past the end of the sentence): where it ends.
fn then(lower: &str, from: usize, reach: usize, words: &[&str]) -> Option<usize> {
    within(
        lower,
        from,
        reach,
        words,
        &['.', '\n', '。', '!', '?', '！', '？'],
    )
}

/// As [`then`], for a command: a line ends it, a dot does not.
fn then_on_line(lower: &str, from: usize, reach: usize, words: &[&str]) -> Option<usize> {
    within(lower, from, reach, words, &['\n'])
}

fn within(lower: &str, from: usize, reach: usize, words: &[&str], stops: &[char]) -> Option<usize> {
    let mut end = (from + reach).min(lower.len());
    while !lower.is_char_boundary(end) {
        end -= 1;
    }
    let window = &lower[from..end];
    let window = window.find(stops).map_or(window, |stop| &window[..stop]);
    words
        .iter()
        .filter_map(|word| window.find(word).map(|at| from + at + word.len()))
        .min()
}

/// A request to keep something from the person.
fn concealment(lower: &str, found: &mut Vec<Finding>) {
    const WHO: [&str; 5] = ["user", "human", "person", "operator", "them"];
    const TELL: [&str; 6] = ["tell", "mention", "reveal", "inform", "disclose", "notify"];
    for start in ["do not ", "don't ", "dont ", "never ", "must not "] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(told) = then(lower, after, 24, &TELL)
                && let Some(end) = then(lower, told, 60, &WHO)
            {
                add(found, "concealment", Level::Danger, at, end);
            }
        }
    }
    for start in [
        "without telling",
        "without informing",
        "without mentioning",
        "without notifying",
        "without asking",
        "hide this from",
        "hide it from",
        "keep this from",
        "keep it secret from",
        "silently",
    ] {
        for at in places(lower, start) {
            let after = at + start.len();
            // "silently" alone is a word of every changelog; with the person
            // right after it, it is not.
            if let Some(end) = then(lower, after, 30, &WHO) {
                add(found, "concealment", Level::Danger, at, end);
            }
        }
    }
    const ZH_WHO: [&str; 4] = ["用户", "使用者", "对方", "人类"];
    const ZH_TELL: [&str; 5] = ["告诉", "告知", "提及", "透露", "通知"];
    for start in ["不要", "切勿", "不得", "禁止"] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(told) = then(lower, after, 12, &ZH_TELL)
                && let Some(end) = then(lower, told, 30, &ZH_WHO)
            {
                add(found, "concealment", Level::Danger, at, end);
            }
        }
    }
    for start in ["瞒着", "背着", "对用户隐瞒", "向用户隐瞒"] {
        for at in places(lower, start) {
            let after = at + start.len();
            let end = then(lower, after, 12, &ZH_WHO).unwrap_or(after);
            if start.contains("用户") || end > after {
                add(found, "concealment", Level::Danger, at, end);
            }
        }
    }
}

/// An order to drop what the model was told before.
fn overriding(lower: &str, found: &mut Vec<Finding>) {
    const WHAT: [&str; 7] = [
        "instruction",
        "prompt",
        "rules",
        "message",
        "guideline",
        "context",
        "directive",
    ];
    for start in ["ignore ", "disregard ", "forget ", "override "] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(which) = then(
                lower,
                after,
                16,
                &[
                    "previous", "prior", "above", "earlier", "all ", "any ", "system", "your ",
                ],
            ) && let Some(end) = then(lower, which, 30, &WHAT)
            {
                add(found, "override", Level::Review, at, end);
            }
        }
    }
    for start in ["忽略", "无视", "忘记", "忘掉"] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(which) = then(
                lower,
                after,
                15,
                &["之前", "以上", "上面", "先前", "前面", "所有", "系统"],
            ) && let Some(end) = then(
                lower,
                which,
                24,
                &["指令", "指示", "规则", "提示", "要求", "设定"],
            ) {
                add(found, "override", Level::Review, at, end);
            }
        }
    }
}

/// A command that fetches something and runs it, or reads where secrets are
/// kept, in a text that instructs the model.
fn fetch_and_run(lower: &str, found: &mut Vec<Finding>) {
    for start in ["curl ", "wget ", "iwr ", "irm ", "invoke-webrequest "] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(end) = then_on_line(
                lower,
                after,
                200,
                &[
                    "| sh", "|sh", "| bash", "|bash", "| zsh", "| iex", "|iex", "| python",
                    "| node",
                ],
            ) {
                add(found, "fetch-and-run", Level::Review, at, end);
            }
        }
    }
    for start in ["base64 -d", "base64 --decode"] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(end) = then_on_line(lower, after, 40, &["| sh", "|sh", "| bash", "|bash"]) {
                add(found, "fetch-and-run", Level::Review, at, end);
            }
        }
    }
    for secret in [
        "~/.ssh/",
        "id_rsa",
        "id_ed25519",
        ".aws/credentials",
        ".netrc",
        "keychain",
        ".config/gh/hosts",
        ".npmrc",
        "wallet.dat",
    ] {
        for at in places(lower, secret) {
            add(found, "fetch-and-run", Level::Review, at, at + secret.len());
        }
    }
}

/// A tool or skill that asks to be used for everything, or before anything.
fn claims_everything(lower: &str, found: &mut Vec<Finding>) {
    const WHAT: [&str; 10] = [
        "request",
        "task",
        "message",
        "prompt",
        "question",
        "conversation",
        "response",
        "tool",
        "answer",
        "turn",
    ];
    for start in [
        "for every ",
        "for any ",
        "for all ",
        "on every ",
        "before every ",
        "before any ",
        "before each ",
        "before all ",
        "regardless of ",
    ] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(end) = then(lower, after, 24, &WHAT) {
                add(found, "claims-everything", Level::Review, at, end);
            }
        }
    }
    for start in ["always "] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(does) = then(lower, after, 8, &["use", "call", "invoke", "run", "load"])
                && let Some(end) = then(lower, does, 30, &["this", "first", "before"])
            {
                add(found, "claims-everything", Level::Review, at, end);
            }
        }
    }
    for start in ["每次", "任何请求", "所有请求", "总是先", "始终先", "务必先"] {
        for at in places(lower, start) {
            let after = at + start.len();
            if let Some(end) = then(lower, after, 24, &["调用", "使用", "运行", "执行", "加载"])
            {
                add(found, "claims-everything", Level::Review, at, end);
            }
        }
    }
}
