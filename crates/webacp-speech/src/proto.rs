//! Messages between webacp and the speech program: one JSON object per line
//! on its standard input (requests) and output (events).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    /// Speak text, sentence by sentence. Text for the same `stream` is
    /// appended; `more: false` says there is no more (the rest is spoken
    /// and `done` follows).
    Say {
        stream: String,
        text: String,
        /// The catalog's language key (`zh`, `yue`, `en`, …).
        lang: String,
        /// `model:voice`.
        voice: String,
        #[serde(default)]
        more: bool,
        /// Say what is held back now (a short last sentence waits for the next one to join it), more
        /// may still follow: the agent stopped writing for a while (a tool, a question for the person).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        flush: bool,
        /// The voices of the other languages installed (language → `model:voice`):
        /// a sentence in a language `voice` does not speak is said with its one.
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        others: std::collections::BTreeMap<String, String>,
    },
    /// Stop a stream now (`*`: all; `<prefix>*`: those starting with it):
    /// what is queued is dropped, what is
    /// being synthesized stops before its next chunk.
    Stop { stream: String },
    /// Recognize a recording (a WAV file, base64).
    Transcribe {
        id: u64,
        wav: String,
        /// The recognizer model to use.
        model: String,
        /// A hint, when the page knows the language.
        #[serde(default)]
        lang: Option<String>,
    },
    /// Load models ahead of use.
    Warm { models: Vec<String> },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum Event {
    Ready {
        version: String,
    },
    /// A piece of speech: 16-bit little-endian mono PCM at `rate`, base64.
    /// `text` is the sentence it belongs to (on its first piece only).
    Audio {
        stream: String,
        seq: u64,
        rate: u32,
        pcm: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    /// Everything said for this stream (after `more: false`), or stopped.
    Done {
        stream: String,
        stopped: bool,
    },
    Transcript {
        id: u64,
        text: String,
        lang: Option<String>,
        /// What kind of sound it mostly was, when the model tells (`Speech`, `BGM`, `Cough`, …).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sound: Option<String>,
    },
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        stream: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<u64>,
        message: String,
    },
}
