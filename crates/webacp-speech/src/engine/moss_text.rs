//! MOSS-TTS-Nano's text preparation, ported from OpenMOSS's ONNX runtime
//! (Apache-2.0): `normalize_tts_text` (`tts_robust_normalizer_single_script.py`,
//! a robustness cleanup, not number or date expansion) and the split of long
//! text into pieces of at most 75 tokens (`onnx_tts_runtime.py`). WeTextProcessing
//! is not used (as in the owner's lab).

use std::sync::LazyLock;

use fancy_regex::{Captures, Regex};

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid pattern")
}

const CJK: &str = r"[\x{3400}-\x{4dbf}\x{4e00}-\x{9fff}\x{3040}-\x{30ff}]";
const PROT: &str = r"___PROT\d+___";
const LATINISH: &str =
    r"(?:___PROT\d+___|(?=[A-Za-z0-9._/+:-]*[A-Za-z])[A-Za-z0-9][A-Za-z0-9._/+:-]*)";
const ARROWS: &str = r"\s*(?:<[-=]+>|[-=]+>|<[-=]+|[→←↔⇒⇐⇔⟶⟵⟷⟹⟸⟺↦↤↪↩])\s*";
const CLOSERS: &str = "\"')]}）】》〉」』”’";

/// Tokens kept as they are: URLs, emails, mentions, subreddits, hashtags,
/// `.dotfiles`, file names and versions. In this order.
static PROTECT: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"https?://[^\s\x{3000}，。！？；、）】》〉」』]+",
        r"(?<![\w.+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![\w.-])",
        r"(?<![A-Za-z0-9_])@[A-Za-z0-9_]{1,32}",
        r"(?<![A-Za-z0-9_])(?:u|r)/[A-Za-z0-9_]+",
        r"(?<![A-Za-z0-9_])#(?!\s)[^\s#]+",
        r"(?<![A-Za-z0-9_])\.(?=[A-Za-z0-9._-]*[A-Za-z0-9])[A-Za-z0-9._-]+",
        r"(?<![A-Za-z0-9_])(?=[A-Za-z0-9._/+:-]*[A-Za-z])(?=[A-Za-z0-9._/+:-]*[./+:-])[A-Za-z0-9][A-Za-z0-9._/+:-]*(?![A-Za-z0-9_])",
    ]
    .iter()
    .map(|p| re(p))
    .collect()
});

struct Rules {
    md_link: Regex,
    line_prefixes: [Regex; 4],
    arrows: Regex,
    prot: Regex,
    spaces: Vec<(Regex, &'static str)>,
    structural: Vec<(Regex, &'static str)>,
    dashes: Regex,
    repeated: Vec<(Regex, &'static str)>,
    mixed_qe: Regex,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| Rules {
    md_link: re(r"\[([^\[\]]+?)\]\((https?://[^)\s]+)\)"),
    line_prefixes: [
        re(r"^#{1,6}\s+"),
        re(r"^>\s+"),
        re(r"^[-*+]\s+"),
        re(r"^\d+[.)]\s+"),
    ],
    arrows: re(ARROWS),
    prot: re(PROT),
    spaces: vec![
        (re(r"[ \t\r\f\v]+"), " "),
        (re(&format!(r"({CJK})\s+(?={CJK})")), "${1}"),
        (re(&format!(r"({CJK})\s+(?=\d)")), "${1}"),
        (re(&format!(r"(\d)\s+(?={CJK})")), "${1}"),
        (re(&format!(r"({CJK})(?=({LATINISH}))")), "${1} "),
        (re(&format!(r"(({LATINISH}))(?={CJK})")), "${1} "),
        (re(r" {2,}"), " "),
        (re(r"\s+([，。！？；：、”’」』】）》])"), "${1}"),
        (re(r"([（【「『《“‘])\s+"), "${1}"),
        (re(r"([，。！？；：、])\s*"), "${1}"),
        (re(r"\s+([,.;!?])"), "${1}"),
        (re(r" {2,}"), " "),
    ],
    structural: vec![
        (re(r"\[\s*([^\[\]]+?)\s*\]"), "\"${1}\""),
        (re(r"\{\s*([^{}]+?)\s*\}"), "\"${1}\""),
        (re(r"[【〖『「]\s*([^】〗』」]+?)\s*[】〗』」]"), "\"${1}\""),
        (
            re(
                r"(^|[。！？!?；;]\s*)《([^》]+)》(?=\s*(?:___PROT\d+___|[—–―-]{2,}|$|[。！？!?；;，,]))",
            ),
            "${1}${2}",
        ),
        (re(ARROWS), "，"),
    ],
    dashes: re(r"\s*(?:—|–|―|-){2,}\s*"),
    repeated: vec![
        (re(r"(?:\.{3,}|…{2,}|……+)"), "。"),
        (re(r"[。．]{2,}"), "。"),
        (re(r"[，,]{2,}"), "，"),
        (re(r"[!！]{2,}"), "！"),
        (re(r"[?？]{2,}"), "？"),
    ],
    mixed_qe: re(r"[!?！？]{2,}"),
});

fn sub(text: &str, r: &Regex, with: &str) -> String {
    r.replace_all(text, with).into_owned()
}

/// `normalize_tts_text`: the cleanup the runtime applies to every request.
pub fn normalize(text: &str) -> String {
    let r = &*RULES;
    let text = base_cleanup(text);
    let text = markdown_and_lines(&text);
    let text = sub(&text, &r.arrows, "，");
    let (text, protected) = protect(&text);
    let text = visible_underscores(&text);
    let text = spaces(&text);
    let mut text = text;
    for (p, with) in &r.structural {
        text = sub(&text, p, with);
    }
    text = sub(&text, &r.dashes, "。");
    for (p, with) in &r.repeated {
        text = sub(&text, p, with);
    }
    text = r
        .mixed_qe
        .replace_all(&text, |c: &Captures<'_, str>| {
            let s = &c[0];
            let q = s.contains(['?', '？']);
            let e = s.contains(['!', '！']);
            match (q, e) {
                (true, true) => "？！",
                (true, false) => "？",
                _ => "！",
            }
            .to_string()
        })
        .into_owned();
    let text = spaces(&text);
    // Restore placeholders in a single pass so literal `___PROT0___` inside a
    // protected span cannot recursively re-expand later indices.
    let text = if protected.is_empty() {
        text
    } else {
        let mut restored = String::with_capacity(text.len());
        let mut last = 0;
        for m in r.prot.find_iter(&text).flatten() {
            restored.push_str(&text[last..m.start()]);
            let idx = m
                .as_str()
                .strip_prefix("___PROT")
                .and_then(|s| s.strip_suffix("___"))
                .and_then(|s| s.parse::<usize>().ok())
                .and_then(|i| protected.get(i));
            restored.push_str(idx.map_or(m.as_str(), String::as_str));
            last = m.end();
        }
        restored.push_str(&text[last..]);
        restored
    };
    text.trim()
        .split('\n')
        .map(|l| terminal_punctuation(l.trim()))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn base_cleanup(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\u{3000}', " ")
        .chars()
        .filter(|&c| matches!(c, '\n' | '\t' | ' ') || !is_other(c))
        .collect()
}

fn markdown_and_lines(text: &str) -> String {
    let r = &*RULES;
    let text = sub(text, &r.md_link, "${1} ${2}");
    let mut merged = String::new();
    for raw in text.split(['\n', '\u{2028}', '\u{2029}']) {
        let mut line = raw.trim().to_string();
        if line.is_empty() {
            continue;
        }
        for p in &r.line_prefixes {
            line = sub(&line, p, "");
        }
        if !merged.is_empty() {
            merged = terminal_punctuation(&merged);
        }
        merged.push_str(&line);
    }
    merged
}

fn protect(text: &str) -> (String, Vec<String>) {
    let mut protected = Vec::new();
    let mut text = text.to_string();
    for p in PROTECT.iter() {
        text = p
            .replace_all(&text, |c: &Captures<'_, str>| {
                protected.push(c[0].to_string());
                format!("___PROT{}___", protected.len() - 1)
            })
            .into_owned();
    }
    (text, protected)
}

fn visible_underscores(text: &str) -> String {
    let mut out = String::new();
    let mut last = 0;
    for m in RULES.prot.find_iter(text).flatten() {
        out.push_str(&text[last..m.start()].replace('_', " "));
        out.push_str(m.as_str());
        last = m.end();
    }
    out.push_str(&text[last..].replace('_', " "));
    out
}

fn spaces(text: &str) -> String {
    let mut text = text.to_string();
    for (p, with) in &RULES.spaces {
        text = sub(&text, p, with);
    }
    text.trim().to_string()
}

/// Adds `。` unless the text already ends in punctuation (before any closing quotes).
fn terminal_punctuation(text: &str) -> String {
    let last = text
        .trim_end()
        .chars()
        .rev()
        .find(|c| !CLOSERS.contains(*c));
    match last {
        _ if text.is_empty() => String::new(),
        Some(c) if is_punctuation(c) => text.to_string(),
        _ => format!("{text}。"),
    }
}

/// Unicode general category C (control, format, private use); unassigned
/// code points are not detected.
fn is_other(c: char) -> bool {
    c.is_control()
        || matches!(c as u32,
            0xAD | 0x600..=0x605 | 0x61C | 0x6DD | 0x70F | 0x890..=0x891 | 0x8E2 | 0x180E
            | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F
            | 0xFEFF | 0xFFF9..=0xFFFB | 0x110BD | 0x110CD | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F
            | 0xE000..=0xF8FF | 0xF0000..=0x10FFFF)
}

/// Unicode general category P (punctuation), for the scripts webacp speaks.
pub(crate) fn is_punctuation(c: char) -> bool {
    if c.is_ascii() {
        return c.is_ascii_punctuation() && !"$+<=>^`|~".contains(c);
    }
    matches!(c as u32,
        0xA1 | 0xA7 | 0xAB | 0xB6 | 0xB7 | 0xBB | 0xBF | 0x37E | 0x387 | 0x55A..=0x55F
        | 0x589 | 0x60C | 0x61B | 0x61F | 0x6D4 | 0x964 | 0x965 | 0xE5A | 0xE5B
        | 0x104A | 0x104B | 0x1362
        | 0x2010..=0x2027 | 0x2030..=0x2043 | 0x2045..=0x2051 | 0x2053..=0x205E
        | 0x2E00..=0x2E4F
        | 0x3001..=0x3003 | 0x3008..=0x3011 | 0x3014..=0x301F | 0x3030 | 0x303D | 0x30A0 | 0x30FB
        | 0xFE10..=0xFE19 | 0xFE30..=0xFE52 | 0xFE54..=0xFE61 | 0xFE63 | 0xFE68 | 0xFE6A | 0xFE6B
        | 0xFF01..=0xFF03 | 0xFF05..=0xFF0A | 0xFF0C..=0xFF0F | 0xFF1A | 0xFF1B | 0xFF1F | 0xFF20
        | 0xFF3B..=0xFF3D | 0xFF3F | 0xFF5B | 0xFF5D | 0xFF5F..=0xFF65)
}

const SENTENCE_END: &str = ".!?。！？；;";
const CLAUSE: &str = ",，、；;：:";
const CLOSING: &str = "\"'”’)]}）】》」』";

fn contains_cjk(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(c as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF)
    })
}

/// Python's `str.split()` without arguments, counted.
fn words(text: &str) -> usize {
    text.split_whitespace().count()
}

/// `split_voice_clone_text`: text over `max` tokens is cut at sentence ends,
/// then at clause marks, then anywhere, and the pieces regrouped up to `max`
/// tokens each. One piece: the text as it is.
pub fn split(text: &str, max: usize, count: &dyn Fn(&str) -> usize) -> Vec<String> {
    let text = text.trim();
    if text.is_empty() {
        return Vec::new();
    }
    let max = max.max(1);
    let prepared = prepare_for_chunking(text);
    let mut sentences = split_by(&prepared, SENTENCE_END);
    if sentences.is_empty() {
        sentences.push(prepared.trim().to_string());
    }
    let mut slices: Vec<(usize, String)> = Vec::new();
    for sentence in sentences {
        let sentence = sentence.trim();
        if sentence.is_empty() {
            continue;
        }
        let n = count(sentence);
        if n <= max {
            slices.push((n, sentence.to_string()));
            continue;
        }
        let mut clauses = split_by(sentence, CLAUSE);
        if clauses.len() <= 1 {
            clauses = vec![sentence.to_string()];
        }
        for clause in clauses {
            let clause = clause.trim();
            if clause.is_empty() {
                continue;
            }
            let n = count(clause);
            if n <= max {
                slices.push((n, clause.to_string()));
                continue;
            }
            for piece in split_by_budget(clause, max, count) {
                let piece = piece.trim();
                if !piece.is_empty() {
                    slices.push((count(piece), piece.to_string()));
                }
            }
        }
    }
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut current_n = 0;
    for (n, s) in slices {
        if current.is_empty() {
            current = s;
            current_n = n;
        } else if current_n + n > max {
            chunks.push(current.trim().to_string());
            current = s;
            current_n = n;
        } else {
            current = join(&current, &s);
            current_n = count(&current);
        }
    }
    if !current.is_empty() {
        chunks.push(current.trim().to_string());
    }
    if chunks.len() > 1 {
        chunks
    } else {
        vec![text.to_string()]
    }
}

/// The pause the runtime puts between two pieces, after `piece`.
pub fn pause_after(piece: &str) -> f32 {
    if words(piece) <= 4 { 0.40 } else { 0.24 }
}

fn prepare_for_chunking(text: &str) -> String {
    let mut t = text.trim().replace(['\r', '\n'], " ");
    while t.contains("  ") {
        t = t.replace("  ", " ");
    }
    if contains_cjk(&t) {
        if !t.ends_with(|c| SENTENCE_END.contains(c)) {
            t.push('。');
        }
        return t;
    }
    let mut chars = t.chars();
    if let Some(first) = chars.next()
        && first.is_lowercase()
    {
        t = first.to_uppercase().chain(chars).collect();
    }
    if t.chars().last().is_some_and(char::is_alphanumeric) {
        t.push('.');
    }
    if words(&t) < 5 {
        t = format!("        {t}");
    }
    t
}

fn split_by(text: &str, marks: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut current = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        current.push(c);
        if marks.contains(c) {
            let mut j = i + 1;
            while j < chars.len() && CLOSING.contains(chars[j]) {
                current.push(chars[j]);
                j += 1;
            }
            let s = current.trim();
            if !s.is_empty() {
                out.push(s.to_string());
            }
            current.clear();
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            i = j;
            continue;
        }
        i += 1;
    }
    let tail = current.trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

fn join(left: &str, right: &str) -> String {
    if left.is_empty() {
        return right.to_string();
    }
    if right.is_empty() {
        return left.to_string();
    }
    if contains_cjk(left) || contains_cjk(right) {
        format!("{left}{right}")
    } else {
        format!("{left} {right}")
    }
}

fn split_by_budget(text: &str, max: usize, count: &dyn Fn(&str) -> usize) -> Vec<String> {
    let mut rest: Vec<char> = text.trim().chars().collect();
    let mut pieces = Vec::new();
    let s = |c: &[char]| c.iter().collect::<String>();
    while !rest.is_empty() {
        if count(&s(&rest)) <= max {
            pieces.push(s(&rest));
            break;
        }
        let (mut low, mut high, mut best) = (1usize, rest.len(), 1usize);
        while low <= high {
            let middle = (low + high) / 2;
            let candidate = s(&rest[..middle]);
            let candidate = candidate.trim();
            if candidate.is_empty() {
                low = middle + 1;
                continue;
            }
            if count(candidate) <= max {
                best = middle;
                low = middle + 1;
            } else {
                high = middle - 1;
            }
        }
        let mut cut = best;
        let prefix = &rest[..best];
        // A boundary in the last 24 characters, when there is one.
        let floor = prefix.len().saturating_sub(24);
        if let Some(i) = (floor..prefix.len()).rev().find(|&i| {
            let c = prefix[i];
            c == ' ' || CLAUSE.contains(c) || SENTENCE_END.contains(c)
        }) {
            cut = i + 1;
        }
        let mut piece = s(&rest[..cut]).trim().to_string();
        if piece.is_empty() {
            piece = s(&rest[..best]).trim().to_string();
            cut = best;
        }
        pieces.push(piece);
        rest = s(&rest[cut..]).trim().chars().collect();
    }
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The test cases of `tts_robust_normalizer_single_script.py`.
    #[test]
    fn the_runtimes_cases() {
        let cases = [
            (
                "2026 年 3 月 31 日，安全研究员 Chaofan Shou (@Fried_rice) 发现 Anthropic 的 npm 包中暴露了 .map 文件，",
                "2026年3月31日，安全研究员 Chaofan Shou (@Fried_rice) 发现 Anthropic 的 npm 包中暴露了 .map 文件，",
            ),
            (
                "别把 .env、.npmrc、.gitignore 提交上去。",
                "别把 .env、.npmrc、.gitignore 提交上去。",
            ),
            (
                "请检查 bundle.min.js、package.json 和 processing_moss_tts.py。",
                "请检查 bundle.min.js、package.json 和 processing_moss_tts.py。",
            ),
            (
                "index.d.ts 里也有同样的问题。",
                "index.d.ts 里也有同样的问题。",
            ),
            (
                "Bug 的讨论可以精确到 v2.3.1 (Build 15)。",
                "Bug 的讨论可以精确到 v2.3.1 (Build 15)。",
            ),
            ("3.0.0-rc.1 还不能上生产。", "3.0.0-rc.1 还不能上生产。"),
            (
                "fabric-api-0.91.3+1.20.2.jar 需要单独下载。",
                "fabric-api-0.91.3+1.20.2.jar 需要单独下载。",
            ),
            (
                "仓库地址是 https://github.com/instructkr/claude-code",
                "仓库地址是 https://github.com/instructkr/claude-code。",
            ),
            (
                "联系邮箱：ops+tts@example.ai",
                "联系邮箱：ops+tts@example.ai。",
            ),
            (
                "@Fried_rice 说这是 source map 暴露。",
                "@Fried_rice 说这是 source map 暴露。",
            ),
            ("去 r/singularity 看讨论。", "去 r/singularity 看讨论。"),
            (
                "#张雪峰#张雪峰[话题]#张雪峰事件",
                "#张雪峰#张雪峰[话题]#张雪峰事件。",
            ),
            (
                "关注@biscuit0228_并转发#thetime_tbs",
                "关注 @biscuit0228_ 并转发 #thetime_tbs。",
            ),
            ("[S1]你好。[S2]收到。", "\"S1\"你好。\"S2\"收到。"),
            (
                "请模仿 {whisper} 的语气说“别出声”。",
                "请模仿 \"whisper\" 的语气说“别出声”。",
            ),
            ("订单号：[AB-1234-XYZ]", "订单号：\"AB-1234-XYZ\"。"),
            (
                "〖重磅〗《新品发布》——现在开始！",
                "\"重磅\"《新品发布》。现在开始！",
            ),
            (
                "【公告】今天 20:00 维护——预计 30 分钟。",
                "\"公告\"今天20:00维护。预计30分钟。",
            ),
            ("『特别提醒』「不要外传」", "\"特别提醒\"\"不要外传\"。"),
            ("他说【重要通知】明天发布。", "他说\"重要通知\"明天发布。"),
            (
                "请求接入 -> 身份与策略判定 -> 域服务处理",
                "请求接入，身份与策略判定，域服务处理。",
            ),
            ("A->B", "A，B。"),
            (
                "配置中心→推理编排→运行时执行",
                "配置中心，推理编排，运行时执行。",
            ),
            ("我喜欢《哈姆雷特》这本书。", "我喜欢《哈姆雷特》这本书。"),
            ("真的假的？？？！！！", "真的假的？！"),
            (
                "这个包把 app.js.map 也发上去了......太离谱了！！！",
                "这个包把 app.js.map 也发上去了。太离谱了！",
            ),
            (
                "【系统提示】请模仿{sad}低沉语气，说“今天下雨了……”",
                "\"系统提示\"请模仿\"sad\"低沉语气，说“今天下雨了。”",
            ),
            ("This   is   a   test.", "This is a test."),
            (
                "这 是\u{3000}一 段  含有多种空白的文本。",
                "这是一段含有多种空白的文本。",
            ),
            ("这是Anthropic的npm包", "这是 Anthropic 的 npm 包。"),
            ("今天update到v2.3.1了", "今天 update 到 v2.3.1 了。"),
            ("处理app.js.map文件", "处理 app.js.map 文件。"),
            ("foo_bar", "foo bar。"),
            ("中文_ABC", "中文 ABC。"),
            ("关注@foo_bar", "关注 @foo_bar。"),
            (
                "详情见 [release note](https://github.com/example/release)",
                "详情见 release note https://github.com/example/release。",
            ),
            (
                "# I made a free open source app to help with markdown files",
                "I made a free open source app to help with markdown files。",
            ),
            (
                "- 修复 .map 泄露\n- 发布 v2.3.1",
                "修复 .map 泄露。发布 v2.3.1。",
            ),
            (
                "1. 安装依赖\n2. 运行测试\n3. 发布 v2.3.1",
                "安装依赖。运行测试。发布 v2.3.1。",
            ),
            ("第一行\n第二行\n第三行", "第一行。第二行。第三行。"),
            ("今天发布", "今天发布。"),
            ("他说\"你好\"", "他说\"你好\"。"),
            ("今天发布。", "今天发布。"),
            ("第一行\n第二行。", "第一行。第二行。"),
            ("第一行\n\n第二行", "第一行。第二行。"),
            (
                "详见 https://x.com/\u{200b}Safety",
                "详见 https://x.com/Safety。",
            ),
        ];
        for (input, expected) in cases {
            let once = normalize(input);
            assert_eq!(once, expected, "{input}");
            assert_eq!(normalize(&once), once, "{input}: twice");
        }
    }

    #[test]
    fn long_text_is_split_at_sentences() {
        // One token per character, for the test.
        let count = |s: &str| s.chars().count();
        assert_eq!(split("短句。", 75, &count), vec!["短句。"]);
        let long = "第一句话比较长一些。第二句话也不短！第三句？";
        assert_eq!(
            split(long, 12, &count),
            vec!["第一句话比较长一些。", "第二句话也不短！第三句？"]
        );
        let clauses = "一二三四五，六七八九十，甲乙丙丁戊。";
        assert_eq!(
            split(clauses, 8, &count),
            vec!["一二三四五，", "六七八九十，", "甲乙丙丁戊。"]
        );
    }
}
