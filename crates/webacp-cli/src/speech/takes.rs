//! The audio of what was said, kept so that saying the same thing again plays the same take
//! (DESIGN.md §18): a reply read aloud as it was written, then read again from the conversation,
//! sounds as it did. The speech program groups sentences into batches as the text comes (for
//! smooth joins), so synthesizing the whole text again would group them differently.
//!
//! Each stream's pieces are copied as they go to the page (nothing waits for this), and a stream
//! that finished whole becomes a take, under its voice, language and words. A request for a whole
//! text (`more: false` at once) that has a take is answered from it. Bounded: the least recently
//! used takes go first; a stream too long to keep is not kept. Without its take, the text is
//! synthesized again (and may then sound a little different).

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Arc;

/// All takes together, at most (base64 PCM: 24 kHz 16-bit is about 64 KiB a second, so ~17 minutes).
pub const TOTAL_BYTES: usize = 64 << 20;
/// One take, at most (~4 minutes): a longer stream is not kept.
pub const TAKE_BYTES: usize = 16 << 20;
/// Streams being recorded at once, at most (each page has a few).
const RECORDING: usize = 64;

#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub seq: u64,
    pub rate: u32,
    pub pcm: String,
    pub text: Option<String>,
}

struct Recording {
    key: String,
    pieces: Vec<Piece>,
    bytes: usize,
    /// Too long, or its voice changed midway: not kept.
    spoiled: bool,
}

#[derive(Default)]
pub struct Takes {
    recording: HashMap<String, Recording>,
    kept: HashMap<String, Arc<Vec<Piece>>>,
    /// Least recently used first.
    order: VecDeque<String>,
    bytes: usize,
}

/// What a take is found by: the voice, the language, the other languages' voices, and the words
/// (letters and digits only: how the text was cut into requests, its spaces and marks, do not count).
pub fn key(lang: &str, voice: &str, others: &BTreeMap<String, String>, text: &str) -> String {
    let words: String = text
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    format!("{}|{words}", prefix(lang, voice, others))
}

/// The voice part of a key (`Takes::said` adds the words as they come).
pub fn prefix(lang: &str, voice: &str, others: &BTreeMap<String, String>) -> String {
    let others: Vec<String> = others.iter().map(|(l, v)| format!("{l}={v}")).collect();
    format!("{lang}|{voice}|{}", others.join(","))
}

impl Takes {
    /// A take of this whole text, if one was kept (it is now the most recently used).
    /// Whether `stream` has been given text already (its first request has gone).
    pub fn going(&self, stream: &str) -> bool {
        self.recording.contains_key(stream)
    }

    pub fn find(&mut self, key: &str) -> Option<Arc<Vec<Piece>>> {
        let take = self.kept.get(key)?.clone();
        if let Some(i) = self.order.iter().position(|k| k == key) {
            let k = self.order.remove(i).unwrap();
            self.order.push_back(k);
        }
        Some(take)
    }

    /// Text for `stream` going to the speech program: its words so far, under the voice's key
    /// (`key` of everything said on it so far).
    pub fn said(&mut self, stream: &str, prefix: &str, text: &str) {
        if !self.recording.contains_key(stream) && self.recording.len() >= RECORDING {
            return;
        }
        let r = self
            .recording
            .entry(stream.to_string())
            .or_insert_with(|| Recording {
                key: format!("{prefix}|"),
                pieces: Vec::new(),
                bytes: 0,
                spoiled: false,
            });
        if !r.key.starts_with(&format!("{prefix}|")) {
            r.spoiled = true;
        }
        r.key.extend(
            text.chars()
                .filter(|c| c.is_alphanumeric())
                .flat_map(char::to_lowercase),
        );
    }

    /// A piece of its audio, on its way to the page.
    pub fn piece(&mut self, stream: &str, piece: &Piece) {
        let Some(r) = self.recording.get_mut(stream) else {
            return;
        };
        if r.spoiled {
            return;
        }
        r.bytes += piece.pcm.len();
        if r.bytes > TAKE_BYTES {
            r.spoiled = true;
            r.pieces = Vec::new();
            return;
        }
        r.pieces.push(piece.clone());
    }

    /// The stream ended: whole, it is kept; stopped, it is not.
    pub fn done(&mut self, stream: &str, stopped: bool) {
        let Some(r) = self.recording.remove(stream) else {
            return;
        };
        if stopped || r.spoiled || r.pieces.is_empty() {
            return;
        }
        self.keep(r.key, r.pieces, r.bytes);
    }

    /// Streams stopped by name, `*` (all of a channel's, as `<channel><sep>*`) included.
    pub fn stopped(&mut self, pattern: &str) {
        match pattern.strip_suffix('*') {
            Some(prefix) => self.recording.retain(|s, _| !s.starts_with(prefix)),
            None => {
                self.recording.remove(pattern);
            }
        }
    }

    fn keep(&mut self, key: String, pieces: Vec<Piece>, bytes: usize) {
        if let Some(old) = self.kept.remove(&key) {
            self.bytes -= old.iter().map(|p| p.pcm.len()).sum::<usize>();
            self.order.retain(|k| *k != key);
        }
        while self.bytes + bytes > TOTAL_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(old) = self.kept.remove(&oldest) {
                self.bytes -= old.iter().map(|p| p.pcm.len()).sum::<usize>();
            }
        }
        self.bytes += bytes;
        self.order.push_back(key.clone());
        self.kept.insert(key, Arc::new(pieces));
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.kept.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn piece(seq: u64, bytes: usize) -> Piece {
        Piece {
            seq,
            rate: 24_000,
            pcm: "A".repeat(bytes),
            text: (seq == 0).then(|| "Hello there.".into()),
        }
    }

    #[test]
    fn a_reply_streamed_in_pieces_is_found_by_its_whole_text() {
        let mut t = Takes::default();
        let none = BTreeMap::new();
        let prefix = &super::prefix("en", "pocket-en:alba", &none);
        t.said("c1\u{1}r1", prefix, "Hello ");
        t.piece("c1\u{1}r1", &piece(0, 10));
        t.said("c1\u{1}r1", prefix, "there. How are");
        t.piece("c1\u{1}r1", &piece(1, 10));
        t.said("c1\u{1}r1", prefix, " you?");
        t.piece("c1\u{1}r1", &piece(2, 10));
        t.done("c1\u{1}r1", false);
        let found = t
            .find(&key(
                "en",
                "pocket-en:alba",
                &none,
                "Hello there.\n\nHow are you?",
            ))
            .expect("the take");
        assert_eq!(found.len(), 3);
        assert_eq!(found[0], piece(0, 10));
        // Another voice, another language: not the same take.
        assert!(
            t.find(&key(
                "en",
                "pocket-en:alba-2",
                &none,
                "Hello there. How are you?"
            ))
            .is_none()
        );
        assert!(
            t.find(&key(
                "de",
                "pocket-en:alba",
                &none,
                "Hello there. How are you?"
            ))
            .is_none()
        );
    }

    #[test]
    fn stopped_spoiled_or_too_long_streams_are_not_kept() {
        let mut t = Takes::default();
        t.said("a", "en|v|", "one");
        t.piece("a", &piece(0, 10));
        t.done("a", true);
        t.said("b", "en|v|", "two");
        t.said("b", "en|w|", "three");
        t.piece("b", &piece(0, 10));
        t.done("b", false);
        t.said("c", "en|v|", "four");
        t.piece("c", &piece(0, TAKE_BYTES + 1));
        t.done("c", false);
        t.said("d", "en|v|", "five");
        t.piece("d", &piece(0, 10));
        t.stopped("d");
        t.done("d", false);
        assert_eq!(t.len(), 0);
    }

    #[test]
    fn the_least_recently_used_go_first() {
        let mut t = Takes::default();
        let big = TAKE_BYTES - 1;
        // Four fit (TOTAL_BYTES is four of the largest).
        for s in ["a", "b", "c", "d"] {
            t.said(s, "en|v|", s);
            t.piece(s, &piece(0, big));
            t.done(s, false);
        }
        assert_eq!(t.len(), 4);
        // "a" used again: "b" is now the oldest, and goes for a fifth.
        assert!(t.find("en|v||a").is_some());
        t.said("e", "en|v|", "e");
        t.piece("e", &piece(0, big));
        t.done("e", false);
        assert!(t.find("en|v||a").is_some() && t.find("en|v||e").is_some());
        assert!(t.find("en|v||b").is_none());
        assert!(t.bytes <= TOTAL_BYTES);
    }
}
