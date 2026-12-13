//! canto-tts-nano's text side (typangaa's `canto_tts`, Apache-2.0): Hong Kong
//! Cantonese is not read as characters but as Jyutping, split into onset,
//! rime and tone tokens that the fine-tune added to MOSS's vocabulary.
//!
//! text → Jyutping (canto-hk-g2p, its Rust core, dictionaries from the model
//! folder's `g2p/`) → `<o-ng> <r-o> <t5> …` (English words stay as they are)
//! → token ids: the added tokens by exact match, everything between them by
//! sentencepiece. Ported from `core/cantophon.py` and `backends/onnx_backend.py`.

use std::collections::HashMap;
use std::path::Path;

use sentencepiece_rust::SentencePieceProcessor;

use super::moss::Frontend;
use super::{Result, err};

const ONSETS: [&str; 19] = [
    "ng", "gw", "kw", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "w", "z", "c", "s",
    "j",
];

const RIMES: &str = "a aa aai aau aam aan aang aap aat aak \
    ai au am an ang ap at ak \
    e ei eu em eng ep et ek \
    i iu im in ing ip it ik \
    o oi ou om on ong op ot ok \
    oe oeng oet oek \
    eoi eon eot \
    u ui un ung ut uk \
    yu yun yut \
    m ng";

pub struct Canto {
    g2p: canto_g2p::Pipeline,
    sp: SentencePieceProcessor,
    /// The added tokens, longest first, and their ids.
    added: Vec<(String, i32)>,
}

impl Canto {
    pub fn open(dir: &Path) -> Result<Canto> {
        let g2p = canto_g2p::Pipeline::from_dir_opts(&dir.join("g2p"), true)
            .map_err(|e| format!("g2p: {e}"))?;
        let sp = SentencePieceProcessor::open(dir.join("tokenizer.model"))
            .map_err(|e| format!("tokenizer.model: {e}"))?;
        let bytes = std::fs::read(dir.join("added_tokens.json"))
            .map_err(|e| format!("added_tokens.json: {e}"))?;
        let map: HashMap<String, i32> = serde_json::from_slice(&bytes).map_err(err)?;
        let mut added: Vec<(String, i32)> = map.into_iter().collect();
        added.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then(a.0.cmp(&b.0)));
        Ok(Canto { g2p, sp, added })
    }

    /// Text → the phoneme string the model reads (`cantophon.text_to_string`).
    pub fn phonemes(&self, text: &str) -> String {
        let jyutping = self.g2p.convert(text);
        let mut out: Vec<String> = Vec::new();
        for token in jyutping.split_whitespace() {
            match syllable(token) {
                Some(parts) => out.extend(parts),
                None => out.push(token.to_string()),
            }
        }
        out.join(" ")
    }

    /// Exact added-token matches; sentencepiece for the text between them.
    pub fn encode(&self, text: &str) -> Result<Vec<i32>> {
        let mut ids = Vec::new();
        let mut plain = 0;
        let mut i = 0;
        let flush = |ids: &mut Vec<i32>, part: &str| -> Result<()> {
            if !part.is_empty() {
                ids.extend(self.sp.encode(part).map_err(err)?);
            }
            Ok(())
        };
        while i < text.len() {
            let rest = &text[i..];
            if let Some((token, id)) = self
                .added
                .iter()
                .find(|(t, _)| rest.starts_with(t.as_str()))
            {
                flush(&mut ids, &text[plain..i])?;
                ids.push(*id);
                i += token.len();
                plain = i;
            } else {
                i += rest.chars().next().map_or(1, char::len_utf8);
            }
        }
        flush(&mut ids, &text[plain..])?;
        Ok(ids)
    }
}

impl Frontend for Canto {
    fn frames_per_token(&self) -> f32 {
        1.5
    }

    fn chunks(&self, text: &str) -> Result<Vec<(Vec<i32>, f32)>> {
        let prepared = prepare(&self.phonemes(text));
        if prepared.is_empty() {
            return Ok(Vec::new());
        }
        Ok(vec![(self.encode(&prepared)?, 0.0)])
    }
}

/// `safe_prepare_text`: one line, single spaces, a sentence end.
fn prepare(text: &str) -> String {
    let mut t = text.trim().replace(['\n', '\r'], " ");
    while t.contains("  ") {
        t = t.replace("  ", " ");
    }
    if !t.is_empty() && !t.ends_with(|c| "。！？.!?；;".contains(c)) {
        t.push('。');
    }
    t
}

/// `ngo5` → `<o-ng> <r-o> <t5>`; None when it is not a Jyutping syllable.
fn syllable(jyutping: &str) -> Option<Vec<String>> {
    let tone = jyutping
        .chars()
        .last()
        .filter(|c| ('1'..='6').contains(c))?;
    let body = &jyutping[..jyutping.len() - 1];
    if body.is_empty() || !body.bytes().all(|b| b.is_ascii_lowercase()) {
        return None;
    }
    let rime = |r: &str| RIMES.split_whitespace().any(|x| x == r);
    let (onset, rest) = if body == "m" || body == "ng" {
        (None, body)
    } else if let Some((o, r)) = ONSETS
        .iter()
        .find_map(|o| body.strip_prefix(o).filter(|r| rime(r)).map(|r| (*o, r)))
    {
        (Some(o), r)
    } else if rime(body) {
        (None, body)
    } else {
        return None;
    };
    let mut out = Vec::new();
    if let Some(o) = onset {
        out.push(format!("<o-{o}>"));
    }
    out.push(format!("<r-{rest}>"));
    out.push(format!("<t{tone}>"));
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn syllables() {
        let s = |j: &str| syllable(j).map(|v| v.join(" "));
        assert_eq!(s("ngo5").as_deref(), Some("<o-ng> <r-o> <t5>"));
        assert_eq!(s("m4").as_deref(), Some("<r-m> <t4>"));
        assert_eq!(s("ng5").as_deref(), Some("<r-ng> <t5>"));
        assert_eq!(s("gwong2").as_deref(), Some("<o-gw> <r-ong> <t2>"));
        assert_eq!(s("aa3").as_deref(), Some("<r-aa> <t3>"));
        assert_eq!(s("jyut6").as_deref(), Some("<o-j> <r-yut> <t6>"));
        assert_eq!(s("OK"), None);
        assert_eq!(s("xyz1"), None);
        assert_eq!(s("，"), None);
    }

    #[test]
    fn preparation() {
        assert_eq!(prepare("<r-o> <t5>  ok"), "<r-o> <t5> ok。");
        assert_eq!(prepare("hello ？"), "hello ？");
        assert_eq!(prepare("  "), "");
    }
}
