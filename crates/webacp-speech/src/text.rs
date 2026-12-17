//! Text before speech: cutting a stream of text into sentences as it
//! arrives ([`Splitter`]), making a sentence speakable ([`clean`]), and
//! telling a sentence's language from its script ([`script_lang`]).

use std::sync::LazyLock;

use regex::Regex;

/// How long a piece of text sounds, in "Latin characters": a CJK
/// character takes about as long to say as three.
fn weight(s: &str) -> usize {
    s.chars().map(|c| if is_wide(c) { 3 } else { 1 }).sum()
}

fn is_wide(c: char) -> bool {
    matches!(c as u32,
        0x1100..=0x11FF | 0x2E80..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF | 0xFF00..=0xFF60 | 0x20000..=0x3FFFF)
}

/// The first piece is cut early, at a comma at least this far in, so the
/// first sound comes quickly.
const FIRST_MIN: usize = 24;
/// Pieces shorter than this are joined to the next.
const SHORT: usize = 15;
/// No piece longer than this: cut at the last comma or space.
const MAX: usize = 300;

const ENDS: &[char] = &['。', '！', '？', '；', '…', '!', '?', ';', '\n'];
const PAUSES: &[char] = &['，', '、', '：', ',', ':', '；', ';', '—'];
const CLOSERS: &[char] = &[
    '"', '\'', '”', '’', '」', '』', '）', ')', ']', '】', '》', '*', '_',
];
const ABBREVIATIONS: &[&str] = &[
    "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "e.g", "i.e", "no", "fig",
    "inc", "ltd", "co", "approx", "dept", "est", "u.s", "a.m", "p.m",
];

/// Sentences out of text that arrives in pieces (an agent's reply as it is
/// written). Code blocks are left out.
pub struct Splitter {
    pending: String,
    #[cfg(test)]
    scanned: std::cell::Cell<usize>,
    /// At the start of a line, the characters that might open or close a
    /// code fence.
    head: String,
    mid_line: bool,
    fence_line: bool,
    in_fence: bool,
    emitted: bool,
    /// Cut the very first clause at a comma once `FIRST_MIN` weight is reached
    /// (helpful for high-latency full-utterance models; disabled for frame-streaming
    /// models so the first sentence isn't sliced unnaturally after 8 CJK chars).
    comma_start: bool,
}

impl Default for Splitter {
    fn default() -> Self {
        Splitter {
            pending: String::new(),
            #[cfg(test)]
            scanned: std::cell::Cell::new(0),
            head: String::new(),
            mid_line: false,
            fence_line: false,
            in_fence: false,
            emitted: false,
            comma_start: true,
        }
    }
}

impl Splitter {
    pub fn new() -> Splitter {
        Splitter::default()
    }

    pub fn set_comma_start(&mut self, on: bool) {
        self.comma_start = on;
    }

    pub fn push(&mut self, text: &str) -> Vec<String> {
        for c in text.chars() {
            self.take(c);
        }
        self.cut(false)
    }

    /// No more text: everything left.
    pub fn finish(&mut self) -> Vec<String> {
        if !self.head.is_empty() && !self.fence_line && !self.in_fence {
            let head = std::mem::take(&mut self.head);
            self.pending.push_str(&head);
        }
        self.head.clear();
        self.cut(true)
    }

    fn take(&mut self, c: char) {
        if self.fence_line {
            if c == '\n' {
                self.fence_line = false;
                self.in_fence = !self.in_fence;
                self.mid_line = false;
            }
            return;
        }
        if !self.mid_line {
            if c == '\n' {
                let head = std::mem::take(&mut self.head);
                if !self.in_fence {
                    self.pending.push_str(&head);
                    self.pending.push('\n');
                }
                return;
            }
            if c == ' ' || c == '\t' || c == '`' || c == '~' {
                self.head.push(c);
                let t = self.head.trim_start();
                if t.starts_with("```") || t.starts_with("~~~") {
                    self.head.clear();
                    self.fence_line = true;
                }
                return;
            }
            self.mid_line = true;
            let head = std::mem::take(&mut self.head);
            if !self.in_fence {
                self.pending.push_str(&head);
            }
        }
        if c == '\n' {
            self.mid_line = false;
        }
        if !self.in_fence {
            self.pending.push(c);
        }
    }

    fn cut(&mut self, all: bool) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        // Advance a slice as sentences are spoken. Move the unfinished
        // tail only once, even when replaying a whole reply in one push.
        let mut pending = self.pending.as_str();
        'pieces: while let Some(mut end) =
            self.boundary(pending, all, !self.emitted && out.is_empty())
        {
            let Some(mut piece) = clean(&pending[..end]).map(|p| ended(&p)) else {
                pending = &pending[end..];
                continue;
            };
            // Short pieces wait for complete sentences to join. If the next
            // one is incomplete, leave this whole group for the next push.
            while weight(&piece) < SHORT {
                let Some(next) = self.boundary(&pending[end..], all, false) else {
                    if all {
                        break;
                    }
                    break 'pieces;
                };
                if let Some(r) = clean(&pending[end..end + next]) {
                    piece = join(&piece, &ended(&r));
                }
                end += next;
            }
            pending = &pending[end..];
            out.push(piece);
        }
        let consumed = self.pending.len() - pending.len();
        self.pending.drain(..consumed);
        if all && let Some(piece) = clean(&std::mem::take(&mut self.pending)) {
            out.push(piece);
        }
        if !out.is_empty() {
            self.emitted = true;
        }
        out
    }

    /// Where the next piece of `p` ends (a byte index), if it is complete.
    /// Only the text decides, not how much of it has arrived: a piece ends
    /// where it would in the whole text.
    fn boundary(&self, p: &str, all: bool, first: bool) -> Option<usize> {
        let chars = p.char_indices();
        #[cfg(test)]
        let chars = chars.inspect(|_| self.scanned.set(self.scanned.get() + 1));
        let mut seen = 0;
        let mut last_pause = None;
        let mut last_space = None;
        // Include quotes, brackets and spaces. Wait for what follows
        // before deciding where the closing punctuation stops.
        let complete = |end: usize| {
            let rest =
                p[end..].trim_start_matches(|c| CLOSERS.contains(&c) || c == ' ' || c == '\t');
            (all || !rest.is_empty()).then_some(p.len() - rest.len())
        };
        for (at, c) in chars {
            let end = at + c.len_utf8();
            seen += if is_wide(c) { 3 } else { 1 };
            if ENDS.contains(&c) {
                return complete(end);
            }
            if c == '.' {
                match p[end..].chars().next() {
                    None => return all.then_some(end),
                    Some(n) if n.is_whitespace() || CLOSERS.contains(&n) => {
                        if !Self::period_ends(&p[..at]) {
                            continue;
                        }
                        return complete(end);
                    }
                    _ => {}
                }
            }
            if PAUSES.contains(&c) {
                last_pause = Some(end);
                // The first piece: at the first comma well in, so the first
                // sound comes quickly (when `comma_start` is enabled).
                if first && self.comma_start && seen >= FIRST_MIN {
                    return complete(end);
                }
            }
            if c == ' ' {
                last_space = Some(end);
            }
            if seen >= MAX {
                return complete(last_pause.or(last_space).unwrap_or(end));
            }
        }
        None
    }

    /// Whether the period after `prefix` ends a sentence.
    fn period_ends(prefix: &str) -> bool {
        let before = prefix.trim_end_matches(|c: char| c.is_alphanumeric() || c == '.');
        let word = &prefix[before.len()..];
        if word.is_empty() {
            return true;
        }
        let lower = word.to_lowercase();
        if ABBREVIATIONS.contains(&lower.trim_end_matches('.')) {
            return false;
        }
        // An initial ("J. Smith").
        if word.chars().count() == 1 && word.chars().all(|c| c.is_uppercase()) {
            return false;
        }
        // A list number at the start of a line ("1. ").
        if word.chars().all(|c| c.is_ascii_digit())
            && before
                .chars()
                .rev()
                .take_while(|&c| c != '\n')
                .all(char::is_whitespace)
        {
            return false;
        }
        true
    }
}

/// A piece with an ending: a line without end punctuation (a heading, a
/// list item) gets one, so it is said as a sentence.
fn ended(piece: &str) -> String {
    let last = piece.chars().last().unwrap_or(' ');
    if last.is_alphanumeric() {
        let cjk = is_wide(last);
        format!("{piece}{}", if cjk { "。" } else { "." })
    } else {
        piece.to_string()
    }
}

pub fn join_pieces(a: &str, b: &str) -> String {
    join(a, b)
}

fn join(a: &str, b: &str) -> String {
    let wide = a.chars().last().is_some_and(is_wide) || b.chars().next().is_some_and(is_wide);
    format!("{a}{}{b}", if wide { "" } else { " " })
}

static IMAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"!\[([^\]]*)\]\([^)]*\)").unwrap());
static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\([^)]*\)").unwrap());
static URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:https?://|www\.)[^\s)>\]]+").unwrap());
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"</?[A-Za-z][^>]*>").unwrap());
static LINE_MARK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+|\|)").unwrap());
static EMPHASIS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[*_~`#|]+").unwrap());
static TABLE_RULE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\s|:\-]+$").unwrap());
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());

fn is_emoji(c: char) -> bool {
    matches!(c as u32, 0x1F000..=0x1FAFF | 0x2600..=0x27BF | 0xFE0F | 0x200D | 0x2B00..=0x2BFF)
}

/// A piece made speakable: Markdown marks, links' addresses, bare URLs,
/// HTML tags and emoji taken out. None when nothing is left to say.
pub fn clean(piece: &str) -> Option<String> {
    if TABLE_RULE.is_match(piece.trim()) {
        return None;
    }
    let s = IMAGE.replace_all(piece, "$1");
    let s = LINK.replace_all(&s, "$1");
    let s = URL.replace_all(&s, "");
    let s = TAG.replace_all(&s, "");
    let s = LINE_MARK.replace_all(&s, "");
    let s = EMPHASIS.replace_all(&s, " ");
    let s: String = s.chars().filter(|c| !is_emoji(*c)).collect();
    let s = SPACES.replace_all(&s, " ");
    let s = s.trim();
    // Spaces before CJK punctuation left by the marks taken out.
    let s = s
        .replace(" ，", "，")
        .replace(" 。", "。")
        .replace(" ,", ",")
        .replace(" .", ".");
    s.chars().any(|c| c.is_alphanumeric()).then_some(s)
}

/// The language a sentence's script says, when it says one: kana → `ja`,
/// Hangul → `ko`, Han → `zh` (or `yue` when that is what the page speaks),
/// Cyrillic → `ru`. Latin script says nothing by itself (None).
pub fn script_lang(text: &str, page_lang: &str) -> Option<&'static str> {
    let (mut kana, mut hangul, mut han, mut cyrillic, mut latin) = (0, 0, 0, 0, 0);
    for c in text.chars() {
        match c as u32 {
            0x3040..=0x30FF | 0x31F0..=0x31FF => kana += 1,
            0xAC00..=0xD7AF | 0x1100..=0x11FF | 0x3130..=0x318F => hangul += 1,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF => han += 1,
            0x0400..=0x04FF => cyrillic += 1,
            _ if c.is_ascii_alphabetic() || ('\u{00C0}'..='\u{024F}').contains(&c) => latin += 1,
            _ => {}
        }
    }
    if kana > 0 {
        return Some("ja");
    }
    if hangul > 0 {
        return Some("ko");
    }
    if han > 0 {
        return Some(if page_lang == "yue" {
            "yue"
        } else if page_lang == "ja" {
            "ja"
        } else {
            "zh"
        });
    }
    if cyrillic > latin {
        return Some(if page_lang == "uk" { "uk" } else { "ru" });
    }
    None
}

/// The language to say a sentence in, with a voice that speaks `langs`:
/// the one its script says, when the voice speaks it; English for a
/// sentence in Latin script on a page in a language that is not written
/// in it (an English sentence in a Japanese reply), when the voice speaks
/// English; otherwise the page's.
pub fn sentence_lang(sentence: &str, page_lang: &str, langs: &[String]) -> String {
    let speaks = |l: &str| langs.iter().any(|x| x == l);
    match script_lang(sentence, page_lang) {
        Some(l) if speaks(l) => l.to_string(),
        None if matches!(page_lang, "zh" | "yue" | "ja" | "ko" | "ru" | "uk" | "bg")
            && sentence.chars().any(|c| c.is_ascii_alphabetic())
            && speaks("en") =>
        {
            "en".to_string()
        }
        _ => page_lang.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(pieces: &[&str]) -> Vec<String> {
        let mut s = Splitter::new();
        let mut out = Vec::new();
        for p in pieces {
            out.extend(s.push(p));
        }
        out.extend(s.finish());
        out
    }

    #[test]
    fn sentences_are_ready_after_their_closing_punctuation() {
        let mut s = Splitter::new();
        assert!(s.push("Dr. Smith paid 3.").is_empty());
        assert_eq!(s.push("5 dollars. 「"), ["Dr. Smith paid 3.5 dollars."]);
        assert!(s.push("今天天气真好！").is_empty());
        assert!(s.push("」 ").is_empty());
        assert_eq!(s.push("Next"), ["「今天天气真好！」"]);
        assert_eq!(s.finish(), ["Next"]);
    }

    #[test]
    fn replay_does_not_scan_the_entire_tail_for_every_sentence() {
        let pair = "Dr. Smith paid 3.5 dollars. 「今天天气真好！」 ";
        let text = pair.repeat(512);
        let mut splitter = Splitter::new();
        let mut pieces = splitter.push(&text);
        pieces.extend(splitter.finish());
        assert_eq!(
            pieces,
            ["Dr. Smith paid 3.5 dollars.", "「今天天气真好！」"].repeat(512)
        );
        let visits = splitter.scanned.get();
        assert!(
            visits <= 2 * text.chars().count(),
            "{visits} visits for one replay"
        );
    }

    #[test]
    fn sentences_as_text_arrives() {
        let mut s = Splitter::new();
        assert!(s.push("今天天气很好").is_empty());
        assert_eq!(
            s.push("，我们一起去公园散步吧。明天"),
            vec!["今天天气很好，我们一起去公园散步吧。"]
        );
        assert!(s.push("再说").is_empty());
        assert_eq!(s.finish(), vec!["明天再说"]);
    }

    #[test]
    fn latin_periods() {
        assert_eq!(
            all(&[
                "Dr. Smith paid 3.5 dollars for it. ",
                "Then he left the shop quietly."
            ]),
            vec![
                "Dr. Smith paid 3.5 dollars for it.",
                "Then he left the shop quietly."
            ]
        );
        // A period at the end of what has arrived may be a decimal point.
        let mut s = Splitter::new();
        assert!(s.push("The value of pi is about 3.").is_empty());
        // And a sentence ends once what follows it (a closing quote?) is there.
        assert!(s.push("14 and that is enough for us. ").is_empty());
        assert_eq!(
            s.push("Next"),
            vec!["The value of pi is about 3.14 and that is enough for us."]
        );
    }

    #[test]
    fn a_long_first_sentence_starts_at_a_comma() {
        let mut s = Splitter::new();
        let out = s.push("根据气象部门的预计，未来三天本市将迎来一次明显的降温过程");
        assert_eq!(out, vec!["根据气象部门的预计，"]);
        // Later sentences are not cut at commas.
        assert!(s.push("，请市民注意添衣保暖，出门带伞").is_empty());
    }

    #[test]
    fn the_pieces_do_not_depend_on_how_the_text_arrives() {
        let texts = [
            "好的，我记下了。下午三点去医院看牙医，回来以后把读书清单整理一下，再给妈妈打个电话。还有别的要我帮忙安排的吗？",
            "好的。嗯。我来看看这个文件里写了什么：「README」里说，先运行 `webacp update`。然后呢？",
            "Sure. I'll check it, then \"run it\" again! Dr. Smith said 3.14 is fine.\n\n1. First item\n2. Second item\n\n```sh\nls\n```\nDone.",
            "根据气象部门的预计，未来三天本市将迎来一次明显的降温过程，请市民注意添衣保暖，出门带伞。好。",
            "OK",
        ];
        for text in texts {
            let whole = all(&[text]);
            let chars: Vec<String> = text.chars().map(String::from).collect();
            let by_char = all(&chars.iter().map(String::as_str).collect::<Vec<_>>());
            assert_eq!(by_char, whole, "char by char: {text}");
            for step in [2, 3, 5, 7, 11] {
                let chunks: Vec<String> = chars.chunks(step).map(|c| c.concat()).collect();
                let pieces = all(&chunks.iter().map(String::as_str).collect::<Vec<_>>());
                assert_eq!(pieces, whole, "in pieces of {step}: {text}");
            }
        }
    }

    #[test]
    fn short_pieces_join_the_next() {
        assert_eq!(
            all(&["好的。我来看看这个文件里写了什么。"]),
            vec!["好的。我来看看这个文件里写了什么。"]
        );
    }

    #[test]
    fn markdown_and_code() {
        let out = all(&[
            "## Plan\n\n- Read **the** [docs](https://x.y/z) first.\n",
            "```rust\nfn main() {}\n```\n",
            "Then run it: see https://example.com now.\n",
        ]);
        assert_eq!(
            out,
            vec!["Plan. Read the docs first.", "Then run it: see now."]
        );
    }

    #[test]
    fn code_fences_split_across_pieces() {
        // "好的。" is short: it waits for the next sentence, past the code.
        let out = all(&["好的。\n`", "``py\nprint(1)\n`", "``\n下面是结果。"]);
        assert_eq!(out, vec!["好的。下面是结果。"]);
    }

    #[test]
    fn lists_are_not_cut_at_their_numbers() {
        assert_eq!(
            all(&["1. Open the file\n2. Save it\n"]),
            vec!["Open the file. Save it."]
        );
    }

    #[test]
    fn sentence_languages() {
        let st: Vec<String> = ["en", "ja", "ko", "ru"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(sentence_lang("Run npm install first.", "ja", &st), "en");
        assert_eq!(sentence_lang("はい、わかりました。", "ja", &st), "ja");
        assert_eq!(sentence_lang("你好。", "ja", &st), "ja");
        let pocket: Vec<String> = vec!["fr".into()];
        assert_eq!(sentence_lang("Bonjour à tous.", "fr", &pocket), "fr");
    }

    #[test]
    fn frame_streaming_mode_skips_early_comma_split() {
        let mut s = Splitter::new();
        s.set_comma_start(false);
        assert!(
            s.push("根据气象部门的预计，未来三天本市将迎来一次明显的降温过程")
                .is_empty()
        );
        assert_eq!(s.push("，请市民注意添衣保暖。下一步").len(), 1);
    }

    #[test]
    fn scripts() {
        assert_eq!(script_lang("これはペンです", "en"), Some("ja"));
        assert_eq!(script_lang("안녕하세요", "en"), Some("ko"));
        assert_eq!(script_lang("你好", "yue"), Some("yue"));
        assert_eq!(script_lang("Привет, мир", "en"), Some("ru"));
        assert_eq!(script_lang("Hello world", "ja"), None);
    }
}
