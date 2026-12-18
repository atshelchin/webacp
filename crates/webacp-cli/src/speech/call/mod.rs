//! A voice call (PROTOCOL.md §3.8.1, DESIGN.md §18.8): the page only sends
//! what its microphone hears and plays what it is sent; this computer
//! listens, notices when the person has finished (or talks over the agent),
//! hears their words, prompts the agent itself and reads the reply aloud as
//! it streams.
//!
//! [`Call`] decides; the channel carries out what it decides ([`Effect`]):
//! notifications for the page, the prompt and `session/cancel` for the
//! agent, speech to say or stop, recordings to transcribe.

pub mod ear;
pub mod silero;

use std::collections::{HashMap, HashSet, VecDeque};

use base64::Engine as _;
use serde_json::{Value, json};

use ear::{BargeMode, END_SILENCE_MS, Ear, Floor, Heard};

/// Internal: a transcription done (pushed on the channel's own queue).
pub const WORDS: &str = "\u{1f}call/words";
/// Speech streams of a call are named `call-<turn>`.
pub const STREAM_PREFIX: &str = "call-";
/// A reply's gist read aloud (characters; the rest stays on the page).
const SPOKEN_CHARS: usize = 320;
/// How much of what was heard an interruption note quotes.
const NOTE_CHARS: usize = 100;
/// Ahead of each turn's words (agent-facing; not in the conversation's record).
pub const PREAMBLE: &str = "(Voice conversation: your reply will be read aloud. Answer in short, natural spoken sentences in the language the person speaks; no tables, code or long lists unless they ask. Before you use any tool, first say in one short sentence what you are about to do, so they are not left in silence.)";

/// The note for the agent after the person stopped its reply: what they heard of it.
pub fn interruption_note(heard: &str, continued: bool) -> String {
    let said = heard.split_whitespace().collect::<Vec<_>>().join(" ");
    if said.is_empty() && continued {
        return "(Voice conversation: the person had not finished: this message continues their previous one, which you began answering before they went on. Take both together as one request.)".into();
    }
    if said.is_empty() {
        return "(Voice conversation: the person stopped your last reply before any of it was read aloud; they heard none of it.)".into();
    }
    let chars: Vec<char> = said.chars().collect();
    let tail = if chars.len() > NOTE_CHARS {
        format!(
            "…{}",
            chars[chars.len() - NOTE_CHARS..].iter().collect::<String>()
        )
    } else {
        said
    };
    format!(
        "(Voice conversation: the person stopped your last spoken reply. They heard it up to \"{tail}\"; nothing after that was heard, so do not assume they know it.)"
    )
}

/// What the channel is to do.
#[derive(Debug, Clone, PartialEq)]
pub enum Effect {
    /// A notification for the page.
    Notify(&'static str, Value),
    /// A prompt for the agent (`id` is the device's own); `hidden` blocks go
    /// to the agent after the recorded ones and stay out of the record.
    Prompt {
        id: String,
        message: Value,
        hidden: Vec<Value>,
    },
    /// A notification for the agent (`session/cancel`).
    ToAgent(Value),
    /// `_webacp/speech/say` params, for this channel.
    Say(Value),
    /// Stop a speech stream of this channel.
    Stop(String),
    /// Hear a recording (WAV, base64), then `WORDS {turn, text, lang}` or `{turn, error}`.
    Transcribe {
        turn: u64,
        wav: String,
        lang: Option<String>,
    },
}

/// The agent's reply being read aloud.
#[derive(Default)]
struct Reading {
    stream: String,
    /// Characters given to speech so far.
    said: usize,
    /// `more: false` sent: nothing more of this reply is read.
    closed: bool,
    /// Speech said everything it was given, or stopped.
    done: bool,
    /// Script-locked language for all synthesis chunks in this reply.
    lang: Option<String>,
    /// Sentences by the seq of their first piece.
    sentences: Vec<(u64, String)>,
    /// The piece the page last said it played.
    played: Option<u64>,
    /// When its first words came, and whether its first sound did (for the log).
    began: Option<std::time::Instant>,
    sounded: bool,
}

pub struct Call {
    pub session: String,
    ear: Ear,
    /// The language to hear and speak, when the page knows it.
    lang: Option<String>,
    voices: Option<Value>,
    spoken: usize,
    /// Blocks after every turn's words (the page's own context).
    context: Vec<Value>,
    /// Blocks after the next turn's words only.
    next: Vec<Value>,
    prefix: String,
    /// Turns heard, and prompts sent (the ids of both).
    turns: u64,
    sent: u64,
    /// The device's prompt in flight: its id, and the language heard.
    prompt: Option<(String, Option<String>)>,
    /// That prompt waits for another page's turn on the same agent to end
    /// (several pages on one agent): the agent is not answering it yet, so
    /// what it says is not this call's to read, and the person talking on
    /// is not cutting in on it.
    waiting: bool,
    /// The page's own prompts in flight in this session.
    page_prompts: Vec<String>,
    /// Short wake words matched while the agent speaks (`BargeMode::Wake`).
    wake_words: Vec<String>,
    /// Turn numbers captured as `Heard::WakeProbe` (early probe while still speaking).
    probes: HashSet<u64>,
    /// Turn numbers captured as `Heard::Candidate` waiting for wake-word check.
    candidates: HashSet<u64>,
    /// Turn numbers of soft speech heard over its voice (`Heard::Quiet`), waiting for their words.
    quiets: HashSet<u64>,
    /// Early wake probe already promoted the active utterance into a turn; the
    /// upcoming final turn should strip a bare wake prefix and drop empty wake-only text.
    wake_promoted: bool,
    /// Early wake probe already interrupted the turn right as a `Candidate` arrived;
    /// let the candidate supply only any trailing command without interrupting twice.
    wake_interrupted_candidate: bool,
    /// Two-phase smart barge: pause playback on onset and wait for CommitBarge / Turn.
    smart_barge: bool,
    /// Playback and agent streaming are currently paused pending barge confirmation.
    barge_paused: bool,
    /// Whether the paused barge started as a continuation of the previous user turn.
    barge_continued: bool,
    /// Agent reply chunks buffered while playback is paused for smart barge-in.
    paused_text: String,
    /// The end of what the agent has said this turn: does it wait for an answer?
    tail: String,
    /// The agent asked the person for permission and waits for the answer: like a tool at work,
    /// talking now does not cut its turn (the page answers the request; the words wait).
    asking: bool,
    /// Words that wait for the agent's turn to end (it was working with a tool).
    queue: VecDeque<(String, Option<String>)>,
    /// For the next turn: what the person heard of the reply they stopped.
    note: Option<String>,
    reading: Option<Reading>,
    /// The rest of a stopped reply is not read.
    hush: bool,
    /// The agent's last tool call, and whether it is still working with it
    /// (not thinking): then the person's words wait for its turn to end.
    tool: Option<(String, bool)>,
    /// Turn numbers heard early (`Heard::Early`): the utterance, the pause and the tier.
    earlies: HashMap<u64, (u64, usize, u8)>,
    /// Turn numbers heard in part (`Heard::Partial`), with their utterance; one at a time.
    partials: HashMap<u64, u64>,
    /// When the last prompt went to the agent (for the log).
    sent_at: Option<std::time::Instant>,
    /// Barge-ins being checked against their words (`Heard::CommitBarge` with a reply paused): the turn
    /// number of each check.
    barge_checks: HashSet<u64>,
    /// The ear's clock (frames) when the page last said its voice was playing.
    played_frame: Option<u64>,
    /// Dictation: what is heard goes to the page as text (`heard` with `dictated: true`), never to the
    /// agent; the agent's replies are not read and do not hold the floor.
    dictate: bool,
}

impl Call {
    /// `_webacp/voice/call` params (the channel checked the session).
    pub fn new(session: String, channel: u32, params: &Value) -> Call {
        let mut call = Call {
            session,
            ear: Ear::new(END_SILENCE_MS),
            lang: None,
            voices: None,
            spoken: SPOKEN_CHARS,
            context: Vec::new(),
            next: Vec::new(),
            prefix: format!("webacp-call-{channel}-"),
            turns: 0,
            sent: 0,
            prompt: None,
            waiting: false,
            page_prompts: Vec::new(),
            wake_words: Vec::new(),
            probes: HashSet::new(),
            candidates: HashSet::new(),
            quiets: HashSet::new(),
            wake_promoted: false,
            wake_interrupted_candidate: false,
            smart_barge: false,
            barge_paused: false,
            barge_continued: false,
            paused_text: String::new(),
            tail: String::new(),
            asking: false,
            queue: VecDeque::new(),
            note: None,
            reading: None,
            hush: false,
            tool: None,
            earlies: HashMap::new(),
            partials: HashMap::new(),
            sent_at: None,
            barge_checks: HashSet::new(),
            played_frame: None,
            dictate: false,
        };
        call.settings(params);
        call
    }

    /// The settings a page may change during the call.
    pub fn settings(&mut self, params: &Value) {
        if let Some(pause) = params.get("pause").and_then(Value::as_f64) {
            self.ear.set_pause((pause * 1000.0).clamp(500.0, 30_000.0));
        }
        if let Some(lang) = params.get("lang") {
            self.lang = lang.as_str().filter(|l| !l.is_empty()).map(str::to_owned);
        }
        if let Some(voices) = params.get("voices") {
            self.voices = voices.is_object().then(|| voices.clone());
        }
        if let Some(spoken) = params.get("spoken").and_then(Value::as_u64) {
            self.spoken = spoken as usize;
        }
        if let Some(end) = params.get("endOn").and_then(Value::as_str) {
            self.ear.auto = end != "tap";
        }
        if let Some(context) = params.get("context").and_then(Value::as_array) {
            self.context = context.clone();
        }
        if let Some(dictate) = params.get("dictate").and_then(Value::as_bool) {
            self.dictate = dictate;
        }
        if let Some(smart) = params.get("smartBarge").and_then(Value::as_bool) {
            self.smart_barge = smart;
        }
        if let Some(wake) = params.get("wakeWord") {
            let mut words: Vec<String> = Vec::new();
            for raw in wake
                .as_str()
                .unwrap_or("")
                .split([',', '|', '，', '/'])
                .map(str::trim)
                .filter(|w| !w.is_empty())
            {
                if !words.iter().any(|w| w.eq_ignore_ascii_case(raw)) {
                    words.push(raw.to_string());
                }
                if let Some(primary) = extract_primary_wake_word(raw)
                    && !words.iter().any(|w| w.eq_ignore_ascii_case(primary))
                {
                    words.push(primary.to_string());
                }
            }
            // Longest match first so compound names win over short prefixes.
            words.sort_by_key(|w| std::cmp::Reverse(w.chars().count()));
            self.wake_words = words;
        }
        if let Some(mode) = params.get("bargeIn").and_then(Value::as_str) {
            self.ear.barge_mode = match mode {
                "wake" if !self.wake_words.is_empty() => BargeMode::Wake,
                "tap" => BargeMode::Tap,
                _ => BargeMode::Natural,
            };
        } else if self.ear.barge_mode == BargeMode::Wake && self.wake_words.is_empty() {
            self.ear.barge_mode = BargeMode::Natural;
        }
    }

    /// The prompt ids that are the device's.
    #[cfg(test)]
    pub fn owns(&self, id: &str) -> bool {
        id.starts_with(&self.prefix)
    }

    /// The agent has a turn under way (the device's or the page's).
    fn agent_busy(&self) -> bool {
        self.prompt.is_some() || !self.page_prompts.is_empty()
    }

    fn floor(&self, playing: bool) -> Floor {
        if self.dictate {
            return Floor {
                playing: false,
                agent: false,
            };
        }
        let reading = self.reading.as_ref().is_some_and(|r| !r.done);
        // At work or waiting for the person: its words said so far do not keep the floor (what still
        // plays does).
        let working = self.tool.as_ref().is_some_and(|t| t.1) || self.asking;
        Floor {
            playing,
            agent: playing
                || (reading && !working)
                || (self.agent_busy() && !working && !self.waiting),
        }
    }

    /// `_webacp/voice/hear {data, playing?}`: audio from the page.
    pub fn hear(&mut self, params: &Value) -> Result<Vec<Effect>, String> {
        const MAX_HEAR_B64: usize = 512 * 1024; // ~12 s of 16 kHz mono s16le per frame
        let data = params.get("data").and_then(Value::as_str).unwrap_or("");
        if data.len() > MAX_HEAR_B64 {
            return Err("audio chunk is too large".to_string());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| "data: 16-bit PCM as base64".to_string())?;
        let pcm: Vec<i16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes([b[0], b[1]]))
            .collect();
        let playing = params.get("playing").filter(|p| p.is_object());
        if let (Some(p), Some(r)) = (playing, self.reading.as_mut())
            && p.get("stream").and_then(Value::as_str) == Some(r.stream.as_str())
        {
            r.played = p.get("seq").and_then(Value::as_u64).or(r.played);
        }
        if playing.is_some() {
            self.played_frame = Some(self.ear.frames());
        }
        let heard = self.ear.hear(&pcm, self.floor(playing.is_some()));
        if !heard.is_empty() {
            let names: Vec<&str> = heard.iter().map(Heard::name).collect();
            tracing::debug!(
                frames = self.ear.frames(),
                events = ?names,
                "voice activity"
            );
        }
        Ok(self.apply(heard))
    }

    /// `_webacp/voice/tap`: what they said goes out; else the agent stops.
    pub fn tap(&mut self) -> Vec<Effect> {
        let (sent, heard) = self.ear.tap();
        let mut out = self.apply(heard);
        if !sent && !self.dictate {
            if self.barge_paused {
                out.extend(self.commit_paused_barge());
            } else {
                out.extend(self.interrupt(false));
            }
        }
        out
    }

    pub fn mute(&mut self, on: bool) -> Vec<Effect> {
        let heard = self.ear.set_muted(on);
        self.apply(heard)
    }

    /// `_webacp/voice/next {prompt}`: blocks for the next turn only.
    /// Drop the words waiting for the agent's turn to end; how many there were.
    pub fn unqueue(&mut self) -> usize {
        let n = self.queue.len();
        self.queue.clear();
        n
    }

    pub fn next(&mut self, blocks: Vec<Value>) {
        self.next = blocks;
    }

    fn apply(&mut self, heard: Vec<Heard>) -> Vec<Effect> {
        let mut out = Vec::new();
        for h in heard {
            match h {
                Heard::Hearing(on) => {
                    if !on && self.barge_paused {
                        out.extend(self.resume_paused_barge());
                    }
                    out.push(Effect::Notify("_webacp/voice/hearing", json!({ "on": on })));
                }
                Heard::Duck => out.push(Effect::Notify(
                    "_webacp/voice/barge",
                    json!({ "action": "duck" }),
                )),
                Heard::Release => out.push(Effect::Notify(
                    "_webacp/voice/barge",
                    json!({ "action": "release" }),
                )),
                Heard::Interrupt { continued } => {
                    if self.smart_barge && self.reading.is_some() {
                        self.barge_paused = true;
                        self.barge_continued = continued;
                        out.push(Effect::Notify(
                            "_webacp/voice/barge",
                            json!({ "action": "pause" }),
                        ));
                    } else {
                        out.extend(self.interrupt(continued));
                    }
                }
                // Sustained sound over its paused voice: on a laptop's own speakers the agent's echo,
                // turned down by the browser as much as a person's voice is, sounds the same. What was
                // said decides: heard first, compared with what it was saying (`words`).
                Heard::CommitBarge => {
                    if self.barge_paused && self.barge_checks.is_empty() {
                        self.turns += 1;
                        self.barge_checks.insert(self.turns);
                        let audio = self.ear.turn_so_far();
                        out.push(self.transcribe(&audio));
                    }
                }
                Heard::WakeProbe { audio } => {
                    self.turns += 1;
                    self.probes.insert(self.turns);
                    out.push(Effect::Transcribe {
                        turn: self.turns,
                        wav: base64::engine::general_purpose::STANDARD.encode(wav(&audio)),
                        lang: self.lang.clone(),
                    });
                }
                Heard::Quiet { audio } => {
                    self.turns += 1;
                    self.quiets.insert(self.turns);
                    out.push(self.transcribe(&audio));
                }
                Heard::Candidate { audio } => {
                    self.turns += 1;
                    self.candidates.insert(self.turns);
                    out.push(Effect::Transcribe {
                        turn: self.turns,
                        wav: base64::engine::general_purpose::STANDARD.encode(wav(&audio)),
                        lang: self.lang.clone(),
                    });
                }
                Heard::Early {
                    audio,
                    utterance,
                    mark,
                    tier,
                } => {
                    if self.barge_paused || self.wake_promoted {
                        continue;
                    }
                    self.turns += 1;
                    self.earlies.insert(self.turns, (utterance, mark, tier));
                    out.push(self.transcribe(&audio));
                }
                Heard::Partial { audio, utterance } => {
                    if !self.partials.is_empty() {
                        continue;
                    }
                    self.turns += 1;
                    self.partials.insert(self.turns, utterance);
                    out.push(self.transcribe(&audio));
                }
                Heard::Turn { audio } => {
                    self.turns += 1;
                    out.push(Effect::Transcribe {
                        turn: self.turns,
                        wav: base64::engine::general_purpose::STANDARD.encode(wav(&audio)),
                        lang: self.lang.clone(),
                    });
                }
            }
        }
        out
    }

    fn transcribe(&self, audio: &[i16]) -> Effect {
        Effect::Transcribe {
            turn: self.turns,
            wav: base64::engine::general_purpose::STANDARD.encode(wav(audio)),
            lang: self.lang.clone(),
        }
    }

    /// Words heard early or in part: shown while they talk; heard early and sounding finished, the turn
    /// ends now (no `Heard::Turn` follows). `None`: not such words.
    fn ahead(
        &mut self,
        turn: u64,
        text: &str,
        lang: Option<String>,
        sound: Option<&str>,
        failed: bool,
    ) -> Option<Vec<Effect>> {
        let (utterance, early) = if let Some(u) = self.partials.remove(&turn) {
            (u, None)
        } else if let Some((u, mark, tier)) = self.earlies.remove(&turn) {
            (u, Some((mark, tier)))
        } else {
            return None;
        };
        let current = utterance == self.ear.utterance() && self.ear.hearing();
        if failed
            || text.is_empty()
            || is_stt_noise_artifact(text)
            || heard_in_noise(text, sound)
            || !current
        {
            return Some(Vec::new());
        }
        let mut out = vec![Effect::Notify(
            "_webacp/voice/partial",
            json!({ "text": text }),
        )];
        if let Some((mark, tier)) = early
            && !self.barge_paused
            && !self.wake_promoted
            && !is_backchannel(text)
            && sounds_finished(text, tier)
            && self.ear.end_early(utterance, mark)
        {
            tracing::debug!(tier, "a call's turn ended early: its words sound finished");
            let cleaned = if self.wake_words.is_empty() {
                text.to_string()
            } else {
                strip_wake_prefix(text, &self.wake_words)
            };
            self.queue.push_back((cleaned, lang));
            out.extend(self.flush());
        }
        Some(out)
    }

    /// What the agent said last ends with a question: a lone "嗯" or "mm-hmm" now answers it.
    fn asked(&self) -> bool {
        let t = self.tail.trim_end_matches(|c: char| {
            c.is_whitespace() || matches!(c, '"' | '”' | '」' | ')' | '）')
        });
        t.ends_with(['?', '？'])
            || t.trim_end_matches(['。', '.', '!', '！'])
                .ends_with(['吗', '呢', '吧', '么'])
    }

    /// Words heard over its voice that are its own: most of their characters' pairs are in the
    /// sentences it was saying (the ones played and the next few).
    fn echoes(&self, heard: &str) -> bool {
        let Some(r) = self.reading.as_ref() else {
            return false;
        };
        // Its voice long quiet (it waits for the person, it runs a tool): no echo now, whatever the words.
        // 3 s of 32 ms frames.
        let lately = self
            .played_frame
            .is_some_and(|at| self.ear.frames().saturating_sub(at) <= 94);
        if !lately {
            return false;
        }
        let upto = r.played.unwrap_or(0) + 3;
        let said: String = r
            .sentences
            .iter()
            .filter(|(seq, _)| *seq <= upto)
            .map(|(_, s)| s.as_str())
            .collect();
        echo_overlap(heard, &said) >= 0.6
    }

    /// The person asks it to stop ("等一下", "wait"), and those are not words of its own reply coming back
    /// (it says "请等一下" itself): heard over music, or matching its words by chance, they still stop it.
    fn told_to_stop(&self, heard: &str) -> bool {
        let Some(phrase) = stop_phrase(heard) else {
            return false;
        };
        let own = self.reading.as_ref().is_some_and(|r| {
            r.sentences.iter().any(|(_, s)| {
                let s: String = s
                    .to_lowercase()
                    .chars()
                    .filter(|c| !is_edge_sep(*c))
                    .collect();
                s.contains(phrase)
            })
        });
        !own
    }

    fn commit_paused_barge(&mut self) -> Vec<Effect> {
        self.barge_paused = false;
        self.paused_text.clear();
        let continued = self.barge_continued;
        self.barge_continued = false;
        self.interrupt(continued)
    }

    fn resume_paused_barge(&mut self) -> Vec<Effect> {
        self.barge_paused = false;
        self.barge_continued = false;
        let mut out = vec![Effect::Notify(
            "_webacp/voice/barge",
            json!({ "action": "resume" }),
        )];
        if !self.paused_text.is_empty() {
            let buffered = std::mem::take(&mut self.paused_text);
            out.extend(self.read(&buffered));
        }
        out
    }

    /// The person took the floor: the reply's voice stops, the agent's turn too.
    fn interrupt(&mut self, continued: bool) -> Vec<Effect> {
        let mut out = vec![Effect::Notify(
            "_webacp/voice/barge",
            json!({ "action": "interrupt" }),
        )];
        let reading = self
            .reading
            .as_ref()
            .filter(|r| !r.done || r.played.is_some());
        let heard = reading.map(|r| {
            let upto = r.played.unwrap_or(0);
            r.sentences
                .iter()
                .filter(|(seq, _)| *seq <= upto && r.played.is_some())
                .map(|(_, s)| s.as_str())
                .collect::<Vec<_>>()
                .join(" ")
        });
        let speaking = reading.is_some();
        if let Some(r) = self.reading.as_mut() {
            if !r.done {
                out.push(Effect::Stop(r.stream.clone()));
            }
            r.closed = true;
            r.done = true;
        }
        self.reading = None;
        // A turn of this call's (or of its page) to stop; not one it waits behind.
        let busy = self.agent_busy() && !self.waiting;
        if !speaking && !busy {
            return out;
        }
        // A second interruption before the person's words went out keeps the first note.
        if speaking || self.note.is_none() {
            self.note = Some(interruption_note(heard.as_deref().unwrap_or(""), continued));
        }
        if busy {
            self.hush = true;
            out.push(Effect::ToAgent(crate::rpc::notification(
                "session/cancel",
                json!({ "sessionId": self.session }),
            )));
        }
        out
    }

    /// The words of a turn (`WORDS`).
    pub fn words(&mut self, params: &Value) -> Vec<Effect> {
        let turn_id = params.get("turn").and_then(Value::as_u64);
        let is_probe = turn_id.is_some_and(|t| self.probes.remove(&t));
        let is_candidate = !is_probe && turn_id.is_some_and(|t| self.candidates.remove(&t));
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let lang = params
            .get("lang")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let sound = params.get("sound").and_then(Value::as_str);
        tracing::debug!(
            turn = turn_id,
            text,
            sound,
            "heard (debug only: what the person said)"
        );
        // Soft speech over its voice: the person's words stop it and are their turn; its own, or a sound, nothing.
        if let Some(turn) = turn_id
            && self.quiets.remove(&turn)
        {
            let own = params.get("error").is_some()
                || (!self.told_to_stop(&text)
                    && (units(&text) < 2
                        || is_stt_noise_artifact(&text)
                        || heard_in_noise(&text, sound)
                        || is_filler(&text)
                        || is_backchannel(&text)
                        || self.echoes(&text)
                        || echo_overlap(&text, &self.tail) >= 0.6));
            tracing::debug!(own, "soft speech over its voice");
            if own {
                return Vec::new();
            }
            let mut out = self.interrupt(false);
            self.queue.push_back((text, lang));
            out.extend(self.flush());
            return out;
        }
        if let Some(turn) = turn_id
            && let Some(out) = self.ahead(
                turn,
                &text,
                lang.clone(),
                sound,
                params.get("error").is_some(),
            )
        {
            return out;
        }
        if let Some(turn) = turn_id
            && self.barge_checks.remove(&turn)
        {
            if !self.barge_paused {
                return Vec::new();
            }
            let failed = params.get("error").is_some();
            if !failed
                && !text.is_empty()
                && !is_stt_noise_artifact(&text)
                && (self.told_to_stop(&text)
                    || (!heard_in_noise(&text, sound) && !self.echoes(&text)))
            {
                return self.commit_paused_barge();
            }
            tracing::debug!(
                heard = text,
                "a barge-in was the agent's own voice (or nothing): it goes on"
            );
            let mut out = self.resume_paused_barge();
            let dropped = self.ear.drop_turn();
            out.extend(self.apply(dropped));
            return out;
        }
        if let Some(error) = params.get("error").and_then(Value::as_str) {
            if is_probe {
                let heard = self.ear.release_wake_duck();
                return self.apply(heard);
            }
            if is_candidate {
                self.wake_interrupted_candidate = false;
                let heard = self.ear.release_wake_duck();
                return self.apply(heard);
            }
            let mut out = if self.barge_paused {
                self.resume_paused_barge()
            } else {
                Vec::new()
            };
            out.push(Effect::Notify(
                "_webacp/voice/error",
                json!({ "message": format!("could not hear what was said: {error}") }),
            ));
            return out;
        }
        if is_probe {
            let Some(remainder) = match_wake_word(&text, &self.wake_words) else {
                let heard = self.ear.release_wake_duck();
                return self.apply(heard);
            };
            let candidate_already_queued = !self.candidates.is_empty();
            let promoted = self.ear.promote_wake_to_turn();
            let mut out = Vec::new();
            let continued = promoted
                .iter()
                .any(|h| matches!(h, Heard::Interrupt { continued: true }));
            for h in promoted {
                match h {
                    Heard::Interrupt { continued } => out.extend(self.interrupt(continued)),
                    Heard::Hearing(on) => {
                        out.push(Effect::Notify("_webacp/voice/hearing", json!({ "on": on })))
                    }
                    _ => {}
                }
            }
            if out
                .iter()
                .all(|e| !matches!(e, Effect::Notify("_webacp/voice/barge", _)))
            {
                out.extend(self.interrupt(continued));
            }
            out.push(Effect::Notify(
                "_webacp/voice/woke",
                json!({ "text": text, "remainder": remainder }),
            ));
            if candidate_already_queued {
                self.wake_interrupted_candidate = true;
            } else {
                self.wake_promoted = true;
            }
            return out;
        }
        if is_candidate {
            let interrupted_by_probe = std::mem::take(&mut self.wake_interrupted_candidate);
            let Some(remainder) = match_wake_word(&text, &self.wake_words) else {
                let heard = self.ear.release_wake_duck();
                return self.apply(heard);
            };
            let mut out = if interrupted_by_probe {
                Vec::new()
            } else {
                let mut o = self.interrupt(false);
                o.push(Effect::Notify(
                    "_webacp/voice/woke",
                    json!({ "text": text, "remainder": remainder }),
                ));
                o
            };
            if !remainder.is_empty() {
                self.queue.push_back((remainder.to_string(), lang));
                out.extend(self.flush());
            }
            return out;
        }
        // A few words in music or another sound, or a lone "um" that answers nothing: not a turn.
        // Unless it is a short answer and one is due (it asked, it waits for a permission): a real "可以" in a
        // room with a sound in it is tagged as music too.
        let filler = is_filler(&text) && !self.asked();
        let noise = heard_in_noise(&text, sound)
            && !((self.asking || self.asked()) && is_short_answer(&text))
            && !self.told_to_stop(&text);
        if filler || noise {
            tracing::debug!(sound, filler, "a call heard a sound, not a turn");
        }
        if text.is_empty() || is_stt_noise_artifact(&text) || filler || noise {
            self.wake_promoted = false;
            let mut out = if self.barge_paused {
                self.resume_paused_barge()
            } else {
                Vec::new()
            };
            out.push(Effect::Notify(
                "_webacp/voice/hearing",
                json!({ "on": false }),
            ));
            return out;
        }
        if self.barge_paused
            && !self.told_to_stop(&text)
            && (is_backchannel(&text) || self.echoes(&text))
        {
            let mut out = self.resume_paused_barge();
            out.push(Effect::Notify(
                "_webacp/voice/hearing",
                json!({ "on": false }),
            ));
            return out;
        }
        let mut out = if self.barge_paused {
            self.commit_paused_barge()
        } else {
            Vec::new()
        };
        let was_wake_promoted = std::mem::take(&mut self.wake_promoted);
        let cleaned = if self.wake_words.is_empty() {
            text
        } else if was_wake_promoted {
            match match_wake_word(&text, &self.wake_words) {
                Some("") => {
                    out.push(Effect::Notify(
                        "_webacp/voice/hearing",
                        json!({ "on": false }),
                    ));
                    return out;
                }
                Some(rest) => rest.to_string(),
                None => text,
            }
        } else {
            strip_wake_prefix(&text, &self.wake_words)
        };
        self.queue.push_back((cleaned, lang));
        out.extend(self.flush());
        out
    }

    /// Send what waits, unless the agent has a turn under way.
    fn flush(&mut self) -> Vec<Effect> {
        if self.dictate {
            return self
                .queue
                .drain(..)
                .map(|(text, lang)| {
                    Effect::Notify(
                        "_webacp/voice/heard",
                        json!({ "text": text, "lang": lang, "dictated": true }),
                    )
                })
                .collect();
        }
        if self.agent_busy() || self.queue.is_empty() {
            if let Some((text, lang)) = self.queue.back().filter(|_| self.agent_busy()) {
                return vec![Effect::Notify(
                    "_webacp/voice/heard",
                    json!({ "text": text, "lang": lang, "queued": true }),
                )];
            }
            return Vec::new();
        }
        let (mut text, lang) = self.queue.pop_front().unwrap();
        while let Some((more, _)) = self.queue.pop_front() {
            text.push('\n');
            text.push_str(&more);
        }
        self.sent += 1;
        let id = format!("{}{}", self.prefix, self.sent);
        let mut prompt = vec![json!({ "type": "text", "text": text })];
        prompt.append(&mut std::mem::take(&mut self.next));
        prompt.extend(self.context.iter().cloned());
        // The device's own words: for the agent only, marked as such.
        let mut hidden = vec![crate::workspace::record::unrecorded(PREAMBLE)];
        if let Some(note) = self.note.take() {
            hidden.push(crate::workspace::record::unrecorded(&note));
        }
        let message = crate::rpc::request(
            &id,
            "session/prompt",
            json!({ "sessionId": self.session, "prompt": prompt }),
        );
        self.prompt = Some((id.clone(), lang.clone()));
        self.sent_at = Some(std::time::Instant::now());
        self.waiting = false;
        self.hush = false;
        self.tool = None;
        self.asking = false;
        self.reading = None;
        self.tail.clear();
        vec![
            Effect::Notify(
                "_webacp/voice/heard",
                json!({ "turn": id, "text": text, "lang": lang }),
            ),
            Effect::Prompt {
                id,
                message,
                hidden,
            },
        ]
    }

    /// The device's prompt waits behind another page's turn (`true`), or
    /// its own turn began (`false`).
    pub fn waiting(&mut self, on: bool) {
        self.waiting = on && self.prompt.is_some();
    }

    /// Whether the device's prompt waits for its turn; its id.
    pub fn waits(&self) -> Option<&str> {
        self.prompt
            .as_ref()
            .filter(|_| self.waiting)
            .map(|(id, _)| id.as_str())
    }

    /// The page sent a prompt of its own in this session.
    pub fn page_prompt(&mut self, message: &Value) {
        if message.pointer("/params/sessionId").and_then(Value::as_str)
            == Some(self.session.as_str())
            && let Some(id) = message.get("id")
        {
            self.page_prompts.push(crate::agents::run::id_key(id));
        }
    }

    /// A line from the agent (after the channel noted it).
    pub fn agent_said(&mut self, message: &Value) -> Vec<Effect> {
        let mut out = Vec::new();
        if self.dictate {
            return out;
        }
        if message.get("method").is_none() {
            let Some(raw) = message.get("id") else {
                return out;
            };
            let id = crate::agents::run::id_key(raw);
            if let Some(own) = raw
                .as_str()
                .filter(|own| self.prompt.as_ref().is_some_and(|(p, _)| p == own))
            {
                let id = own.to_string();
                self.prompt = None;
                self.waiting = false;
                self.tool = None;
                self.asking = false;
                if let Some(r) = self.reading.as_mut().filter(|r| !r.closed) {
                    r.closed = true;
                    out.push(Effect::Say(
                        json!({ "stream": r.stream, "text": "", "more": false }),
                    ));
                }
                let reason = message
                    .pointer("/result/stopReason")
                    .cloned()
                    .unwrap_or(Value::Null);
                let error = message.pointer("/error/message").cloned();
                out.push(Effect::Notify(
                    "_webacp/voice/turn_ended",
                    json!({ "turn": id, "stopReason": reason, "error": error }),
                ));
            } else if let Some(at) = self.page_prompts.iter().position(|p| *p == id) {
                self.page_prompts.remove(at);
                self.tool = None;
                self.asking = false;
            } else {
                return out;
            }
            out.extend(self.flush());
            return out;
        }
        // The agent asks the person, or goes off to a tool: what it said just before is said now,
        // not held back for a sentence to join it (a short "…可以吗？" was never heard).
        let mine = message.pointer("/params/sessionId").and_then(Value::as_str)
            == Some(self.session.as_str());
        let pausing = mine
            && (message["method"] == "session/request_permission"
                || message["params"]["update"]["sessionUpdate"] == "tool_call");
        if mine && message["method"] == "session/request_permission" && self.agent_busy() {
            self.asking = true;
        }
        if pausing
            && let Some(r) = self.reading.as_ref().filter(|r| !r.closed)
            && !self.barge_paused
        {
            out.push(Effect::Say(
                json!({ "stream": r.stream, "text": "", "more": true, "flush": true }),
            ));
        }
        if message.get("method").and_then(Value::as_str) != Some("session/update")
            || message.pointer("/params/sessionId").and_then(Value::as_str)
                != Some(self.session.as_str())
        {
            return out;
        }
        let update = &message["params"]["update"];
        // It goes on: answered (a tool's update that only fills in its details is not that).
        let goes_on = match update["sessionUpdate"].as_str() {
            Some("agent_message_chunk" | "agent_thought_chunk" | "plan") => true,
            Some("tool_call_update") => update["status"].is_string(),
            _ => false,
        };
        if goes_on {
            self.asking = false;
        }
        match update["sessionUpdate"].as_str() {
            // Another page's turn is not this call's reply.
            Some("agent_message_chunk") if self.prompt.is_some() && !self.waiting && !self.hush => {
                if let Some(text) = update.pointer("/content/text").and_then(Value::as_str) {
                    self.tail.push_str(text);
                    if let Some((cut, _)) = self.tail.char_indices().rev().nth(63) {
                        self.tail.drain(..cut);
                    }
                    if self.barge_paused {
                        self.paused_text.push_str(text);
                    } else {
                        out.extend(self.read(text));
                    }
                }
            }
            Some("tool_call") => {
                let open = !matches!(update["status"].as_str(), Some("completed" | "failed"));
                let id = update["toolCallId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string();
                self.tool = Some((id, open && update["kind"].as_str() != Some("think")));
            }
            Some("tool_call_update") => {
                if let Some(t) = self.tool.as_mut()
                    && update["toolCallId"].as_str() == Some(t.0.as_str())
                    && matches!(update["status"].as_str(), Some("completed" | "failed"))
                {
                    t.1 = false;
                }
            }
            _ => {}
        }
        out
    }

    /// Read more of the reply aloud: its gist (`spoken` characters, to the
    /// end of that sentence).
    fn read(&mut self, text: &str) -> Vec<Effect> {
        let fallback_lang = self
            .prompt
            .as_ref()
            .and_then(|p| p.1.clone())
            .or_else(|| self.lang.clone());
        let stream = format!("{STREAM_PREFIX}{}", self.sent);
        let sent_at = self.sent_at;
        let r = self.reading.get_or_insert_with(|| {
            if let Some(at) = sent_at {
                tracing::debug!(
                    ms = at.elapsed().as_millis() as u64,
                    "a call's reply: its first words"
                );
            }
            Reading {
                stream,
                began: Some(std::time::Instant::now()),
                ..Reading::default()
            }
        });
        if r.closed {
            return Vec::new();
        }
        if r.lang.is_none() {
            r.lang = detect_script_lang(text, fallback_lang.as_deref());
        }
        let lang = r.lang.clone().or(fallback_lang);
        let mut piece = text.to_string();
        let mut last = false;
        if self.spoken > 0 && r.said + text.chars().count() > self.spoken {
            let from = self.spoken.saturating_sub(r.said);
            if let Some((i, c)) = text
                .char_indices()
                .skip(from)
                .find(|(_, c)| matches!(c, '.' | '!' | '?' | '。' | '！' | '？' | '\n'))
            {
                piece = text[..i + c.len_utf8()].to_string();
                last = true;
            }
        }
        r.said += piece.chars().count();
        r.closed = last;
        let mut params = json!({ "stream": r.stream, "text": piece, "more": !last });
        if let Some(lang) = lang {
            params["lang"] = json!(lang);
        }
        if let Some(voices) = &self.voices {
            params["voices"] = voices.clone();
        }
        vec![Effect::Say(params)]
    }

    /// Speech of this channel (`_webacp/speech/audio` / `done`, before they go to the page);
    /// whether it goes on to the page. A piece of a reply that was stopped (it was on its way
    /// when the person took the floor) does not: the page plays whatever it gets.
    pub fn speech(&mut self, method: &str, params: &Value) -> bool {
        let stream = params["stream"].as_str().unwrap_or_default();
        let current = self.reading.as_mut().filter(|r| r.stream == stream);
        match (method, current) {
            ("_webacp/speech/audio", Some(r)) => {
                if !r.sounded {
                    r.sounded = true;
                    if let Some(began) = r.began {
                        tracing::debug!(
                            ms = began.elapsed().as_millis() as u64,
                            since_prompt = self.sent_at.map(|t| t.elapsed().as_millis() as u64),
                            "a call's reply: its first sound"
                        );
                    }
                }
                if let (Some(seq), Some(text)) = (params["seq"].as_u64(), params["text"].as_str()) {
                    r.sentences.push((seq, text.to_string()));
                }
                true
            }
            ("_webacp/speech/audio", None) => !stream.starts_with(STREAM_PREFIX),
            ("_webacp/speech/done" | "_webacp/speech/error", Some(r)) => {
                r.done = true;
                true
            }
            _ => true,
        }
    }

    /// The call ends: what is being said stops.
    pub fn hangup(&mut self) -> Vec<Effect> {
        let mut out = Vec::new();
        self.barge_paused = false;
        self.barge_continued = false;
        self.paused_text.clear();
        self.wake_promoted = false;
        self.wake_interrupted_candidate = false;
        if let Some(r) = self.reading.take().filter(|r| !r.done) {
            out.push(Effect::Stop(r.stream));
        }
        out.extend(
            self.ear
                .set_muted(true)
                .into_iter()
                .filter_map(|h| match h {
                    Heard::Release => Some(Effect::Notify(
                        "_webacp/voice/barge",
                        json!({ "action": "release" }),
                    )),
                    _ => None,
                }),
        );
        out
    }
}

/// 16 kHz mono 16-bit WAV.
fn wav(samples: &[i16]) -> Vec<u8> {
    let data = samples.len() as u32 * 2;
    let mut out = Vec::with_capacity(44 + data as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&silero::RATE.to_le_bytes());
    out.extend_from_slice(&(silero::RATE * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data.to_le_bytes());
    for s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

fn is_edge_sep(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '.' | ','
                | '!'
                | '?'
                | '。'
                | '，'
                | '！'
                | '？'
                | ':'
                | '：'
                | ';'
                | '；'
                | '"'
                | '\''
                | '“'
                | '”'
                | '‘'
                | '’'
                | '、'
        )
}

fn trim_edge(s: &str) -> &str {
    s.trim_matches(is_edge_sep)
}

fn detect_script_lang(text: &str, hint: Option<&str>) -> Option<String> {
    let mut cjk = 0usize;
    let mut latin = 0usize;
    for c in text.chars() {
        if ('\u{4E00}'..='\u{9FFF}').contains(&c) {
            cjk += 1;
        } else if c.is_ascii_alphabetic() {
            latin += 1;
        }
    }
    if cjk >= 2 || (cjk > 0 && latin == 0) {
        if let Some(h) = hint
            && matches!(
                h.split(['-', '_']).next().unwrap_or(""),
                "zh" | "yue" | "ja" | "ko"
            )
        {
            return Some(h.to_string());
        }
        return Some("zh".to_string());
    }
    if latin >= 3 {
        if let Some(h) = hint {
            let base = h.split(['-', '_']).next().unwrap_or("");
            if !matches!(base, "" | "zh" | "yue" | "ja" | "ko") {
                return Some(h.to_string());
            }
        }
        return Some("en".to_string());
    }
    None
}

/// A sound sounding: the recognizer tells it was mostly music or another sound (`BGM`, `Cough`, …),
/// not speech, and heard only a few words in it (music sung or played makes "Mm.", "嗯。", "Ba baby"
/// of it). More words over music are someone talking over it: kept.
fn heard_in_noise(text: &str, sound: Option<&str>) -> bool {
    sound.is_some_and(|s| s != "Speech") && units(text) <= 4
}

/// Words that ask it to stop talking ("等一下", "先别说了", "wait", "hold on"). Said in a room with music
/// on, the recognizer tags them as music too; they still stop it: a song rarely sings them, and missing a
/// real "等一下" is worse than stopping for a lyric.
fn stop_phrase(text: &str) -> Option<&'static str> {
    const ZH: &[&str] = &[
        "等一下",
        "等一等",
        "等等",
        "等会",
        "停一下",
        "停下",
        "停停",
        "别说",
        "不要说",
        "别念",
        "打住",
        "暂停",
        "闭嘴",
        "安静",
    ];
    const EN: &[&str] = &[
        "wait",
        "stop",
        "hold on",
        "hang on",
        "pause",
        "enough",
        "shut up",
        "one moment",
        "one sec",
    ];
    let lower = text.to_lowercase();
    let squeezed: String = lower
        .chars()
        .filter(|c| !is_edge_sep(*c) && !c.is_ascii_punctuation())
        .collect();
    if squeezed == "停" {
        return Some("停");
    }
    if let Some(p) = ZH.iter().find(|p| squeezed.contains(**p)) {
        return Some(p);
    }
    let words = format!(
        " {} ",
        lower
            .split(|c: char| !c.is_alphanumeric())
            .filter(|w| !w.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    );
    EN.iter()
        .find(|p| words.contains(&format!(" {p} ")))
        .copied()
}

/// Words, counting each Chinese, Japanese or Korean character as one.
fn units(text: &str) -> usize {
    let mut n = 0;
    let mut in_word = false;
    for c in text.chars() {
        if is_cjk(c) {
            n += 1;
            in_word = false;
        } else if c.is_alphanumeric() {
            if !in_word {
                n += 1;
            }
            in_word = true;
        } else {
            in_word = false;
        }
    }
    n
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3040..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xAC00..=0xD7AF | 0x20000..=0x2FA1F)
}

/// Only sounds people make while they think or listen ("嗯", "呃", "um", "mm-hmm"): not words that
/// say anything ("好", "yes" are not).
fn is_filler(text: &str) -> bool {
    const ZH: &[char] = &[
        '嗯', '呃', '额', '啊', '哦', '噢', '喔', '唔', '哎', '诶', '欸', '哼', '呣',
    ];
    const EN: &[&str] = &[
        "uh", "um", "umm", "uhm", "erm", "er", "mm", "mmm", "hmm", "hmmm", "mhm", "ah", "oh", "eh",
        "huh", "uhhuh", "mmhmm", "mhmm",
    ];
    // "啊？", "huh?": they did not catch it, and say so.
    if text.trim_end().ends_with(['?', '？']) {
        return false;
    }
    let lower = text.to_lowercase();
    let mut any = false;
    // "mm-hmm", "uh-huh" are one sound.
    for word in lower
        .replace(['-', '‐'], "")
        .split(|c: char| !c.is_alphanumeric())
    {
        if word.is_empty() {
            continue;
        }
        any = true;
        let ok = if word.chars().any(is_cjk) {
            word.chars().all(|c| ZH.contains(&c))
        } else {
            EN.contains(&word)
        };
        if !ok {
            return false;
        }
    }
    any
}

fn is_stt_noise_artifact(text: &str) -> bool {
    let t = text.trim();
    // Only punctuation ("." for a noise): no words at all.
    !t.chars().any(char::is_alphanumeric)
        || (t.starts_with('[') && t.ends_with(']'))
        || (t.starts_with('(') && t.ends_with(')'))
        || (t.starts_with('*') && t.ends_with('*') && t.len() <= 24)
}

/// Words heard at a pause sound like a whole turn: at the first early tier only a plain question, at the
/// second also a finished sentence. Recognizers end any clip with punctuation (SenseVoice even a cut-off
/// one), so it takes more: enough words, a question's own words for the first tier, and no word that
/// leads on ("然后", "and") at the end.
fn sounds_finished(text: &str, tier: u8) -> bool {
    const LEAD_ON_ZH: &[&str] = &[
        "然后", "还有", "而且", "但是", "可是", "不过", "就是", "那个", "这个", "所以", "因为",
        "如果", "的话", "或者", "和", "跟", "与", "以及", "并且", "嗯", "呃", "啊", "比如", "就",
        "要", "想", "把", "给", "在", "从", "对",
    ];
    const LEAD_ON_EN: &[&str] = &[
        "and", "but", "so", "or", "because", "um", "uh", "like", "the", "a", "an", "to", "with",
        "if", "then", "of", "for", "about", "that", "which", "my", "your", "is", "are", "i",
    ];
    const ASK_ZH: &[&str] = &[
        "吗",
        "呢",
        "吧",
        "么",
        "什么",
        "怎么",
        "怎样",
        "为什么",
        "哪",
        "几",
        "多少",
        "谁",
        "是否",
        "是不是",
        "能不能",
        "可不可以",
        "有没有",
        "要不要",
    ];
    const ASK_EN: &[&str] = &[
        "what", "what's", "how", "why", "when", "where", "who", "which", "is", "are", "can",
        "could", "would", "will", "do", "does", "did", "should", "shall", "may", "have", "has",
    ];
    let t = text.trim();
    let Some(last) = t.chars().last() else {
        return false;
    };
    let question = matches!(last, '？' | '?');
    let statement = matches!(last, '。' | '.' | '！' | '!');
    if !question && !statement {
        return false;
    }
    let body = t.trim_end_matches(|c: char| !c.is_alphanumeric());
    let lower = body.to_lowercase();
    let wide = body
        .chars()
        .filter(|c| c.is_alphanumeric() && !c.is_ascii())
        .count();
    let words: Vec<&str> = lower.split_whitespace().collect();
    if wide > 0 {
        if LEAD_ON_ZH.iter().any(|w| body.ends_with(w)) {
            return false;
        }
    } else if words.last().is_some_and(|w| LEAD_ON_EN.contains(w)) {
        return false;
    }
    let long = |zh: usize, en: usize| {
        if wide > 0 {
            wide >= zh
        } else {
            words.len() >= en
        }
    };
    if question {
        let asks = if wide > 0 {
            ASK_ZH.iter().any(|w| body.contains(w))
        } else {
            words.first().is_some_and(|w| ASK_EN.contains(w))
        };
        return if tier == 0 {
            asks && long(4, 3)
        } else {
            long(4, 3)
        };
    }
    tier >= 1 && long(6, 4)
}

/// How much of `heard` is in `said`: the share of its pairs of letters (lowercase, letters and digits
/// only) that `said` has too. A recognizer's slips change a few pairs, not most.
fn echo_overlap(heard: &str, said: &str) -> f64 {
    let norm = |s: &str| -> Vec<char> {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect()
    };
    let (h, s) = (norm(heard), norm(said));
    if h.len() < 2 {
        return 0.0;
    }
    let pairs: HashSet<(char, char)> = s.windows(2).map(|w| (w[0], w[1])).collect();
    let hits = h
        .windows(2)
        .filter(|w| pairs.contains(&(w[0], w[1])))
        .count();
    hits as f64 / (h.len() - 1) as f64
}

/// A yes or a no on its own ("可以", "不行", "OK"): what a person says when asked.
fn is_short_answer(text: &str) -> bool {
    const ANSWERS: &[&str] = &[
        "可以",
        "可以的",
        "允许",
        "同意",
        "没问题",
        "继续",
        "去吧",
        "不行",
        "不要",
        "不用",
        "不用了",
        "算了",
        "不可以",
        "拒绝",
        "不",
        "nope",
        "no",
        "go ahead",
        "do it",
    ];
    let trimmed = text
        .trim_matches(|c: char| is_edge_sep(c) || matches!(c, '~' | '-' | '—' | '…'))
        .to_lowercase();
    is_backchannel(text) || ANSWERS.contains(&trimmed.as_str())
}

fn is_backchannel(text: &str) -> bool {
    const BACKCHANNELS: &[&str] = &[
        "嗯", "嗯嗯", "嗯哼", "啊", "哦", "噢", "哎", "诶", "好", "好的", "对", "对对", "对的",
        "行", "是", "是的", "了解", "明白", "uh", "uh huh", "uh-huh", "um", "umm", "mm", "hmm",
        "mhm", "oh", "ah", "er", "ok", "okay", "right", "yeah", "yep", "yes", "sure", "got it",
        "i see",
    ];
    let trimmed = text
        .trim_matches(|c: char| is_edge_sep(c) || matches!(c, '~' | '-' | '—' | '…' | '〜' | '～'))
        .to_lowercase();
    if trimmed.is_empty() || trimmed.chars().count() > 12 {
        return false;
    }
    BACKCHANNELS.contains(&trimmed.as_str())
}

fn extract_primary_wake_word(raw: &str) -> Option<&str> {
    const GENERIC_PARTS: &[&str] = &["code", "cli", "agent", "assistant", "bot", "ai", "app"];
    let first = raw.split(|c: char| c.is_whitespace() || c == '-').next()?;
    if first.len() == raw.trim().len() {
        return None;
    }
    let lower = first.to_ascii_lowercase();
    if first.chars().count() < 4 || GENERIC_PARTS.contains(&lower.as_str()) {
        return None;
    }
    Some(first)
}

fn norm_wake_char(c: char) -> char {
    match c {
        '晓' | '筱' | '肖' => '小',
        '志' | '治' | '知' | '至' | '致' => '智',
        '注' | '住' | '主' => '助',
        '李' | '里' | '理' => '理',
        '黑' => '嘿',
        '喂' | '为' | '微' => '维',
        '客' | '可' => '克',
        '老' => '劳',
        '得' => '德',
        '爱' => '艾',
        '力' | '莉' => '丽',
        '澳' => '奥',
        _ => c.to_ascii_lowercase(),
    }
}

fn chars_wake_eq(a: char, b: char) -> bool {
    if a == b {
        return true;
    }
    if a.is_ascii() && b.is_ascii() {
        return a.eq_ignore_ascii_case(&b);
    }
    let na = norm_wake_char(a);
    let nb = norm_wake_char(b);
    na == nb || a.to_lowercase().eq(b.to_lowercase())
}

fn strip_ci_prefix<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let mut si = s.char_indices();
    for pc in prefix.chars() {
        let (_, sc) = si.next()?;
        if !sc.to_lowercase().eq(pc.to_lowercase()) {
            return None;
        }
    }
    Some(match si.next() {
        Some((idx, _)) => &s[idx..],
        None => "",
    })
}

/// Match `wake` against the beginning of `s`, ignoring spaces/hyphens inside the
/// wake phrase and normalizing common Chinese homophones while keeping ASCII
/// word boundaries strict.
fn strip_relaxed_wake<'a>(s: &'a str, wake: &str) -> Option<&'a str> {
    let wchars: Vec<char> = wake
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '_'))
        .collect();
    if wchars.is_empty() {
        return None;
    }
    let mut si = s.char_indices().peekable();
    let mut matched = 0usize;
    let mut last_end = 0usize;
    while matched < wchars.len() {
        let &(idx, sc) = si.peek()?;
        if matched > 0 && matches!(sc, ' ' | '-' | '_') {
            si.next();
            continue;
        }
        if !chars_wake_eq(sc, wchars[matched]) {
            return None;
        }
        si.next();
        last_end = idx + sc.len_utf8();
        matched += 1;
    }
    let rest = &s[last_end..];
    let ends_ascii = wchars.last().is_some_and(|c| c.is_ascii_alphanumeric());
    if ends_ascii
        && rest
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
    {
        return None;
    }
    Some(rest)
}

fn edit_distance_at_most_1(a: &[char], b: &[char]) -> bool {
    let (la, lb) = (a.len(), b.len());
    if la.abs_diff(lb) > 1 {
        return false;
    }
    let (mut i, mut j, mut edits) = (0, 0, 0);
    while i < la && j < lb {
        if a[i] == b[j] {
            i += 1;
            j += 1;
            continue;
        }
        // Reject single-char prefix/suffix truncation difference on shorter len mismatch?
        // Handled by caller; allow 1 swap/sub/ins/del here.
        edits += 1;
        if edits > 1 {
            return false;
        }
        if la > lb {
            i += 1;
        } else if lb > la {
            j += 1;
        } else {
            i += 1;
            j += 1;
        }
    }
    if i < la || j < lb {
        edits += 1;
    }
    edits <= 1
}

/// Fuzzy match (Levenshtein distance <= 1) for Latin wake words with >= 6 chars.
/// Never matches pure suffix additions like `Antigravityx`.
fn strip_fuzzy_latin_wake<'a>(s: &'a str, wake: &str) -> Option<&'a str> {
    let w_compact: Vec<char> = wake
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if w_compact.len() < 6
        || !wake
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_'))
    {
        return None;
    }
    let max_words = wake.split([' ', '-', '_']).count() + 1;
    let mut words_seen = 0usize;
    let mut cand: Vec<char> = Vec::new();
    let mut in_word = false;
    let mut last_end = 0usize;
    for (idx, c) in s.char_indices() {
        if c.is_ascii_alphanumeric() {
            if !in_word {
                if words_seen >= max_words {
                    break;
                }
                words_seen += 1;
                in_word = true;
            }
            cand.push(c.to_ascii_lowercase());
            last_end = idx + c.len_utf8();
        } else if in_word && matches!(c, ' ' | '-' | '_') {
            in_word = false;
            if cand.len() + 1 >= w_compact.len()
                && edit_distance_at_most_1(&cand, &w_compact)
                && !(cand.len() == w_compact.len() + 1 && cand.starts_with(&w_compact))
            {
                return Some(&s[last_end..]);
            }
        } else {
            break;
        }
    }
    if !cand.is_empty()
        && edit_distance_at_most_1(&cand, &w_compact)
        && !(cand.len() == w_compact.len() + 1 && cand.starts_with(&w_compact))
        && !s[last_end..]
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
    {
        return Some(&s[last_end..]);
    }
    None
}

/// If `text` begins with one of `wake_words` (after an optional short greeting
/// such as `Hey` / `嘿` / `你好`), returns the trailing utterance without the
/// wake word (empty string if they only said the wake word).
pub fn match_wake_word<'a>(text: &'a str, wake_words: &[String]) -> Option<&'a str> {
    const GREETINGS: &[&str] = &[
        "excuse me",
        "hi there",
        "hello",
        "okay",
        "hey",
        "hi",
        "ok",
        "yo",
        "打扰一下",
        "请问",
        "你好",
        "那个",
        "嘿",
        "嗨",
        "喂",
        "嗯",
    ];
    let mut s = trim_edge(text);
    if s.is_empty() || wake_words.is_empty() {
        return None;
    }
    for _ in 0..2 {
        let mut stripped = false;
        for g in GREETINGS {
            if let Some(rest) = strip_ci_prefix(s, g) {
                let ascii_word = g.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ');
                if !ascii_word
                    || rest
                        .chars()
                        .next()
                        .is_none_or(|c| !c.is_ascii_alphanumeric())
                {
                    let next = trim_edge(rest);
                    if !next.is_empty() {
                        s = next;
                        stripped = true;
                    }
                    break;
                }
            }
        }
        if !stripped {
            break;
        }
    }
    for wake in wake_words {
        let w = trim_edge(wake);
        if w.is_empty() {
            continue;
        }
        if let Some(rest) = strip_relaxed_wake(s, w) {
            return Some(trim_edge(rest));
        }
    }
    for wake in wake_words {
        let w = trim_edge(wake);
        if w.is_empty() {
            continue;
        }
        if let Some(rest) = strip_fuzzy_latin_wake(s, w) {
            return Some(trim_edge(rest));
        }
    }
    None
}

fn strip_wake_prefix(text: &str, wake_words: &[String]) -> String {
    match match_wake_word(text, wake_words) {
        Some(rest) if !rest.is_empty() => rest.to_string(),
        _ => text.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call() -> Call {
        Call::new("s1".into(), 7, &json!({ "pause": 1.5 }))
    }

    fn chunk(session: &str, text: &str) -> Value {
        json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session,
                "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": text } } } })
    }

    fn prompted(c: &mut Call) -> String {
        let out = c.words(&json!({ "turn": 1, "text": "what time is it", "lang": "en" }));
        let Some(Effect::Prompt {
            id,
            message,
            hidden,
        }) = out.last()
        else {
            panic!("{out:?}")
        };
        assert_eq!(message["params"]["prompt"][0]["text"], "what time is it");
        assert_eq!(hidden[0]["text"], PREAMBLE);
        assert!(c.owns(id));
        id.clone()
    }

    #[test]
    fn words_become_the_agents_prompt_and_its_reply_is_read_aloud() {
        let mut c = call();
        let id = prompted(&mut c);
        let says = c.agent_said(&chunk("s1", "It is three. "));
        assert_eq!(
            says,
            vec![Effect::Say(
                json!({ "stream": "call-1", "text": "It is three. ", "more": true, "lang": "en" })
            )]
        );
        // Another session's words are not read.
        assert!(c.agent_said(&chunk("s2", "elsewhere")).is_empty());
        let end = c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
        );
        assert!(end.contains(&Effect::Say(
            json!({ "stream": "call-1", "text": "", "more": false })
        )));
        assert!(matches!(
            end.last(),
            Some(Effect::Notify("_webacp/voice/turn_ended", _))
        ));
    }

    #[test]
    fn only_the_gist_is_read() {
        let mut c = call();
        prompted(&mut c);
        let long = "word ".repeat(70) + "end of it. And more after.";
        let out = c.agent_said(&chunk("s1", &long));
        let Some(Effect::Say(p)) = out.first() else {
            panic!()
        };
        assert!(p["text"].as_str().unwrap().ends_with("end of it."));
        assert_eq!(p["more"], false);
        assert!(c.agent_said(&chunk("s1", "Later words.")).is_empty());
    }

    #[test]
    fn talking_over_it_stops_the_voice_and_the_turn_and_tells_the_agent_what_was_heard() {
        let mut c = call();
        prompted(&mut c);
        c.agent_said(&chunk("s1", "First sentence. Second sentence."));
        c.speech(
            "_webacp/speech/audio",
            &json!({ "stream": "call-1", "seq": 0, "text": "First sentence." }),
        );
        c.speech(
            "_webacp/speech/audio",
            &json!({ "stream": "call-1", "seq": 1 }),
        );
        c.speech(
            "_webacp/speech/audio",
            &json!({ "stream": "call-1", "seq": 2, "text": "Second sentence." }),
        );
        c.reading.as_mut().unwrap().played = Some(1);
        let out = c.interrupt(false);
        assert!(out.contains(&Effect::Stop("call-1".into())));
        assert!(
            out.iter()
                .any(|e| matches!(e, Effect::ToAgent(m) if m["method"] == "session/cancel"))
        );
        // What follows of that reply is not read.
        assert!(c.agent_said(&chunk("s1", "more")).is_empty());
        let note = c.note.clone().unwrap();
        assert!(note.contains("\"First sentence.\""), "{note}");
        assert!(!note.contains("Second"));
    }

    #[test]
    fn pieces_of_a_stopped_reply_on_their_way_are_not_passed_on() {
        let mut c = call();
        prompted(&mut c);
        c.agent_said(&chunk("s1", "First sentence. Second sentence."));
        assert!(c.speech(
            "_webacp/speech/audio",
            &json!({ "stream": "call-1", "seq": 0, "text": "First sentence." })
        ));
        c.interrupt(false);
        assert!(!c.speech(
            "_webacp/speech/audio",
            &json!({ "stream": "call-1", "seq": 1 })
        ));
        // Speech the page asked for itself is not the call's.
        assert!(c.speech(
            "_webacp/speech/audio",
            &json!({ "stream": "reply-3", "seq": 0 })
        ));
        assert!(c.speech(
            "_webacp/speech/done",
            &json!({ "stream": "call-1", "stopped": true })
        ));
    }

    #[test]
    fn words_wait_while_the_agent_works_with_a_tool_then_go_together() {
        let mut c = call();
        let id = prompted(&mut c);
        c.agent_said(&json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
            "update": { "sessionUpdate": "tool_call", "toolCallId": "t1", "kind": "execute", "status": "in_progress" } } }));
        assert!(
            !c.floor(false).agent,
            "working with a tool: the floor is free"
        );
        let out = c.words(&json!({ "text": "also check mail" }));
        assert!(
            matches!(&out[..], [Effect::Notify("_webacp/voice/heard", p)] if p["queued"] == true)
        );
        c.words(&json!({ "text": "and the calendar" }));
        let out = c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
        );
        let Some(Effect::Prompt { message, .. }) = out.last() else {
            panic!("{out:?}")
        };
        assert_eq!(
            message["params"]["prompt"][0]["text"],
            "also check mail\nand the calendar"
        );
    }

    #[test]
    fn the_pages_own_context_goes_with_every_turn_next_only_once() {
        let mut c = Call::new(
            "s1".into(),
            1,
            &json!({ "context": [{ "type": "text", "text": "ctx" }] }),
        );
        c.next(vec![json!({ "type": "text", "text": "once" })]);
        let out = c.words(&json!({ "text": "hi" }));
        let Some(Effect::Prompt { id, message, .. }) = out.last() else {
            panic!()
        };
        assert_eq!(message["params"]["prompt"].as_array().unwrap().len(), 3);
        let id = id.clone();
        c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
        );
        let out = c.words(&json!({ "text": "again" }));
        let Some(Effect::Prompt { message, .. }) = out.last() else {
            panic!()
        };
        assert_eq!(message["params"]["prompt"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn nothing_heard_sends_nothing() {
        let mut c = call();
        let out = c.words(&json!({ "text": "  " }));
        assert!(!out.iter().any(|e| matches!(e, Effect::Prompt { .. })));
    }

    #[test]
    fn notes() {
        assert!(interruption_note("", true).contains("continues"));
        assert!(interruption_note("", false).contains("none of it"));
        let long = "x".repeat(300);
        assert!(interruption_note(&long, false).contains(&format!("…{}", "x".repeat(100))));
    }

    #[test]
    fn a_wav_header() {
        let w = wav(&[0, 1, -1]);
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(w.len(), 44 + 6);
        assert_eq!(u32::from_le_bytes(w[24..28].try_into().unwrap()), 16_000);
    }

    #[test]
    fn wake_word_matches_greetings_punctuation_and_boundaries() {
        let words = vec!["Antigravity".to_string(), "小智".to_string()];
        assert_eq!(match_wake_word("Antigravity", &words), Some(""));
        assert_eq!(
            match_wake_word("Hey, Antigravity! Switch to dark mode.", &words),
            Some("Switch to dark mode")
        );
        assert_eq!(
            match_wake_word("嘿，小智：换成柱状图", &words),
            Some("换成柱状图")
        );
        assert_eq!(
            match_wake_word("嘿，你好小智，查一下日志", &words),
            Some("查一下日志")
        );
        assert_eq!(
            match_wake_word("Hey Anti gravity, run tests", &words),
            Some("run tests")
        );
        assert_eq!(
            match_wake_word("Antigravty check status", &words),
            Some("check status")
        );
        assert_eq!(match_wake_word("晓志，打开终端", &words), Some("打开终端"));
        assert_eq!(match_wake_word("Antigravityx hello", &words), None);
        assert_eq!(
            match_wake_word("What is the weather tomorrow?", &words),
            None
        );
        assert_eq!(match_wake_word("Hi there friend", &words), None);

        let mut c = Call::new(
            "s1".into(),
            7,
            &json!({ "bargeIn": "wake", "wakeWord": "Claude Code" }),
        );
        assert_eq!(
            match_wake_word("Hey Claude, explain this function", &c.wake_words),
            Some("explain this function")
        );
        c.settings(&json!({ "wakeWord": "Codex CLI" }));
        assert_eq!(
            match_wake_word("Codex list files", &c.wake_words),
            Some("list files")
        );
    }

    #[test]
    fn smart_barge_pauses_then_resumes_on_backchannel_or_commits_on_speech() {
        let mut c = Call::new("s1".into(), 7, &json!({ "smartBarge": true }));
        let id = prompted(&mut c);
        c.agent_said(&chunk("s1", "Here is part one."));

        // Phase 1: interrupt pauses playback without cancelling the ACP turn yet.
        let paused = c.apply(vec![Heard::Interrupt { continued: false }]);
        assert!(paused.contains(&Effect::Notify(
            "_webacp/voice/barge",
            json!({ "action": "pause" }),
        )));
        assert!(!paused.iter().any(|e| matches!(e, Effect::ToAgent(_))));
        assert!(c.barge_paused);

        // Chunks arriving while paused are buffered cleanly.
        assert!(c.agent_said(&chunk("s1", " Part two.")).is_empty());

        // Backchannel resumes playback + flushes buffered chunk without sending to ACP.
        c.turns += 1;
        let resumed = c.words(&json!({ "turn": c.turns, "text": "嗯嗯", "lang": "zh" }));
        assert!(resumed.contains(&Effect::Notify(
            "_webacp/voice/barge",
            json!({ "action": "resume" }),
        )));
        assert!(resumed.iter().any(|e| matches!(
            e,
            Effect::Say(p) if p["text"] == " Part two."
        )));
        assert!(!c.barge_paused);
        assert!(!resumed.iter().any(|e| matches!(e, Effect::ToAgent(_))));

        // Second pause followed by real substantive speech commits cancellation and queues prompt.
        let _ = c.apply(vec![Heard::Interrupt { continued: true }]);
        c.turns += 1;
        let committed =
            c.words(&json!({ "turn": c.turns, "text": "stop and check tests", "lang": "en" }));
        assert!(committed.contains(&Effect::Notify(
            "_webacp/voice/barge",
            json!({ "action": "interrupt" }),
        )));
        assert!(committed.iter().any(|e| matches!(
            e,
            Effect::ToAgent(m) if m["method"] == "session/cancel"
        )));
        let _ = id;
    }

    #[test]
    fn early_wake_probe_interrupts_and_strips_wake_prefix_on_followup_turn() {
        let mut c = Call::new(
            "s1".into(),
            7,
            &json!({ "bargeIn": "wake", "wakeWord": "Antigravity" }),
        );
        let id = prompted(&mut c);
        c.agent_said(&chunk("s1", "Reading long output now."));

        c.probes.insert(50);
        let woke = c.words(&json!({ "turn": 50, "text": "Hey Antigravity", "lang": "en" }));
        assert!(woke.contains(&Effect::Stop("call-1".into())));
        assert!(
            woke.iter()
                .any(|e| matches!(e, Effect::Notify("_webacp/voice/woke", _)))
        );
        assert!(c.wake_promoted);

        // Agent finishes cancelled turn.
        c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "cancelled" } }),
        );

        // Promoted final turn carries the complete utterance with wake prefix stripped.
        let out = c.words(
            &json!({ "turn": 51, "text": "Hey Antigravity, summarize the diff", "lang": "en" }),
        );
        assert!(out.iter().any(|e| matches!(
            e,
            Effect::Prompt { message, .. } if message["params"]["prompt"][0]["text"] == "summarize the diff"
        )));
    }

    #[test]
    fn reply_stream_locks_language_to_response_script() {
        let mut c = Call::new("s1".into(), 7, &json!({ "lang": "zh" }));
        let _ = prompted(&mut c);
        // Reply starts in English despite Chinese UI hint -> locked to "en" across chunks.
        let first = c.agent_said(&chunk("s1", "Here is the answer."));
        assert!(matches!(
            first.first(),
            Some(Effect::Say(p)) if p["lang"] == "en"
        ));
        let second = c.agent_said(&chunk("s1", " OK"));
        assert!(matches!(
            second.first(),
            Some(Effect::Say(p)) if p["lang"] == "en"
        ));
    }

    #[test]
    fn wake_barge_in_ignores_echo_and_wakes_with_followup() {
        let mut c = Call::new(
            "s1".into(),
            7,
            &json!({ "bargeIn": "wake", "wakeWord": "Antigravity, 小智" }),
        );
        let id = prompted(&mut c);
        c.agent_said(&chunk("s1", "Here is the detailed summary. More follows."));
        assert!(c.reading.is_some());

        // Candidate speech captured while agent holds the floor that is NOT the wake word is ignored.
        c.candidates.insert(90);
        let ignored =
            c.words(&json!({ "turn": 90, "text": "Here is the detailed summary", "lang": "en" }));
        assert!(
            ignored.is_empty(),
            "non-wake echo must not interrupt: {ignored:?}"
        );
        assert!(c.reading.is_some());

        // Candidate speech starting with wake word + follow-up interrupts and queues the follow-up.
        c.candidates.insert(91);
        let woke = c.words(&json!({ "turn": 91, "text": "嘿小智，换成折线图", "lang": "zh" }));
        assert!(woke.contains(&Effect::Stop("call-1".into())));
        assert!(woke.iter().any(|e| matches!(
            e,
            Effect::Notify("_webacp/voice/woke", p) if p["remainder"] == "换成折线图"
        )));
        assert!(woke.iter().any(|e| matches!(
            e,
            Effect::Notify("_webacp/voice/heard", p) if p["text"] == "换成折线图" && p["queued"] == true
        )));

        // Once the cancelled turn finishes, the follow-up prompt is sent immediately.
        let flushed = c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "cancelled" } }),
        );
        assert!(flushed.iter().any(|e| matches!(
            e,
            Effect::Prompt { message, .. } if message["params"]["prompt"][0]["text"] == "换成折线图"
        )));
    }

    #[test]
    fn words_heard_at_a_pause_end_the_turn_only_when_they_sound_finished() {
        // The first tier: a plain question only.
        assert!(sounds_finished("今天下午我有什么安排？", 0));
        assert!(sounds_finished("What's on my schedule this afternoon?", 0));
        assert!(
            !sounds_finished("今天下午。", 0),
            "a statement waits for the second tier"
        );
        assert!(!sounds_finished("明天的天气很好。", 0));
        assert!(!sounds_finished("好吗？", 0), "too short");
        // The second tier: a finished sentence too.
        assert!(sounds_finished("明天上午九点提醒我开会。", 1));
        assert!(sounds_finished("Remind me to call the bank tomorrow.", 1));
        assert!(!sounds_finished("今天下午。", 1), "too short to be sure");
        assert!(
            !sounds_finished("帮我查一下然后。", 1),
            "a word that leads on"
        );
        assert!(!sounds_finished("I need to finish the report and.", 1));
        assert!(
            !sounds_finished("then call the bank about the", 1),
            "no end at all"
        );
        assert!(!sounds_finished("帮我看看这个文件，", 1));
    }

    #[test]
    fn words_heard_early_or_in_part_for_a_turn_gone_by_do_nothing() {
        let mut c = call();
        c.turns = 7;
        c.partials.insert(6, c.ear.utterance() + 5);
        c.earlies.insert(7, (c.ear.utterance() + 5, 0, 1));
        let partial = c.words(&json!({ "turn": 6, "text": "今天下午" }));
        assert!(partial.is_empty(), "{partial:?}");
        let early = c.words(&json!({ "turn": 7, "text": "明天上午九点提醒我开会。" }));
        assert!(early.is_empty(), "{early:?}");
        assert!(c.partials.is_empty() && c.earlies.is_empty());
        assert!(
            c.queue.is_empty() && c.prompt.is_none(),
            "nothing went to the agent"
        );
        let failed = c.words(&json!({ "turn": 99, "error": "no" }));
        assert!(
            failed
                .iter()
                .any(|e| matches!(e, Effect::Notify("_webacp/voice/error", _))),
            "a turn's own words that failed still say so"
        );
    }

    #[test]
    fn dictation_gives_the_page_text_and_the_agent_nothing() {
        let mut c = Call::new("s1".into(), 7, &json!({ "dictate": true }));
        c.queue
            .push_back(("明天上午九点开会".into(), Some("zh".into())));
        let out = c.flush();
        assert_eq!(
            out,
            vec![Effect::Notify(
                "_webacp/voice/heard",
                json!({ "text": "明天上午九点开会", "lang": "zh", "dictated": true })
            )]
        );
        assert!(c.prompt.is_none(), "no prompt for the agent");
        // The agent's own turn neither holds the floor nor is read aloud.
        c.page_prompt(
            &json!({ "id": 1, "method": "session/prompt", "params": { "sessionId": "s1" } }),
        );
        assert!(!c.floor(false).agent);
        assert!(c.agent_said(&chunk("s1", "Hello there.")).is_empty());
        assert!(c.tap().is_empty(), "a tap with nothing said stops nothing");
    }

    #[test]
    fn words_used_as_an_answer_are_not_sent_later() {
        let mut c = call();
        c.queue.push_back(("可以".into(), Some("zh".into())));
        assert_eq!(c.unqueue(), 1);
        assert!(c.flush().is_empty());
    }

    #[test]
    fn talking_while_it_waits_for_permission_does_not_cut_its_turn() {
        let mut c = call();
        prompted(&mut c);
        c.agent_said(&chunk("s1", "我需要先运行一个命令，可以吗？"));
        assert!(c.floor(false).agent, "it is talking");
        c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": 4, "method": "session/request_permission",
            "params": { "sessionId": "s1", "toolCall": { "toolCallId": "t1" }, "options": [] } }),
        );
        assert!(!c.floor(false).agent, "it waits for the person");
        assert!(c.floor(true).agent, "what still plays keeps the floor");
        // Its details filled in: still waiting.
        c.agent_said(&json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s1",
            "update": { "sessionUpdate": "tool_call_update", "toolCallId": "t1", "title": "ls -la" } } }));
        assert!(!c.floor(false).agent);
        // Words now wait for the turn (the page may take them as the answer).
        let out =
            c.words(&json!({ "turn": 2, "text": "今天我们练习一下德语问候吧", "sound": "Speech" }));
        assert!(
            out.iter().any(
                |e| matches!(e, Effect::Notify("_webacp/voice/heard", p) if p["queued"] == true)
            ),
            "{out:?}"
        );
        assert!(
            !out.iter().any(|e| matches!(e, Effect::ToAgent(_))),
            "{out:?}"
        );
        // Answered, it goes on talking: its floor again.
        c.agent_said(&chunk("s1", "好的，"));
        assert!(c.floor(false).agent);
    }

    #[test]
    fn a_few_words_in_music_or_a_lone_um_are_not_a_turn() {
        let sent = |out: &[Effect]| out.iter().any(|e| matches!(e, Effect::Prompt { .. }));
        let mut c = call();
        // What music made of it (heard in a real room, a song through the speakers).
        for (text, sound) in [
            ("Mm.", "BGM"),
            ("Ba baby你。", "BGM"),
            ("デリ？", "BGM"),
            ("。", "Speech"),
        ] {
            let out = c.words(&json!({ "turn": 1, "text": text, "lang": "en", "sound": sound }));
            assert!(!sent(&out), "{text:?} {out:?}");
        }
        // A lone "um" as a turn: they are still thinking.
        for text in ["嗯。", "呃……", "Um.", "Mm-hmm.", "uh huh"] {
            let out = c.words(&json!({ "turn": 1, "text": text, "sound": "Speech" }));
            assert!(!sent(&out), "{text:?} {out:?}");
        }
        // Talking over music; a word that says something; not catching it ("啊？").
        let over = "Can you turn the music down and read me the list";
        for text in [over, "好。", "Yes.", "啊？"] {
            let mut c = call();
            let sound = if text == over { "BGM" } else { "Speech" };
            let out = c.words(&json!({ "turn": 1, "text": text, "sound": sound }));
            assert!(sent(&out), "{text:?} {out:?}");
        }
        // "嗯" after it asked: yes.
        let mut c = call();
        let id = prompted(&mut c);
        c.agent_said(&chunk("s1", "要我帮你把它记下来吗？"));
        c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
        );
        let out = c.words(&json!({ "turn": 2, "text": "嗯。", "sound": "Speech" }));
        assert!(sent(&out), "{out:?}");
        // A short answer the recognizer took for music (a real "可以" in a room with a sound in it): an
        // answer is due, so it is one.
        let mut c = call();
        let id = prompted(&mut c);
        c.agent_said(&chunk("s1", "我需要先运行一个命令，可以吗？"));
        c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
        );
        let out = c.words(&json!({ "turn": 2, "text": "可以。", "sound": "BGM" }));
        assert!(sent(&out), "{out:?}");
        // What music makes of it is still nothing, asked or not.
        let mut c = call();
        let id = prompted(&mut c);
        c.agent_said(&chunk("s1", "我需要先运行一个命令，可以吗？"));
        c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
        );
        let out = c.words(&json!({ "turn": 2, "text": "Ba baby你。", "sound": "BGM" }));
        assert!(!sent(&out), "{out:?}");
    }

    #[test]
    fn words_asking_it_to_stop_cut_in_even_when_tagged_as_music() {
        // In a real room with music on, "等一下" was tagged `BGM` and taken for the music: it went on.
        let barge = |text: &str| {
            let mut c = Call::new("s1".into(), 7, &json!({ "smartBarge": true }));
            let _ = prompted(&mut c);
            c.agent_said(&chunk("s1", "好的，我看了一下。今天下午三点你要去看牙医，回来以后把读书清单整理一下。先确认预约时间。"));
            let _ = c.apply(vec![Heard::Interrupt { continued: false }]);
            c.turns += 1;
            c.barge_checks.insert(c.turns);
            let out = c.words(&json!({ "turn": c.turns, "text": text, "sound": "BGM" }));
            out.iter()
                .any(|e| matches!(e, Effect::ToAgent(m) if m["method"] == "session/cancel"))
        };
        for text in ["等一下。", "先别说了。", "停。", "Wait.", "Hold on!"] {
            assert!(barge(text), "{text:?}");
        }
        // Its words match by chance ("…一下。先…" has the pairs of "等一下先"): still the person.
        assert!(barge("等一下先。"));
        // Its own "请等一下" coming back: its echo, it goes on.
        let mut c = Call::new("s1".into(), 7, &json!({ "smartBarge": true }));
        let _ = prompted(&mut c);
        c.agent_said(&chunk("s1", "好的，请等一下，我查一查。"));
        c.speech(
            "_webacp/speech/audio",
            &json!({ "stream": "call-1", "seq": 0, "text": "好的，请等一下，我查一查。" }),
        );
        c.reading.as_mut().unwrap().played = Some(0);
        c.played_frame = Some(c.ear.frames());
        let _ = c.apply(vec![Heard::Interrupt { continued: false }]);
        c.turns += 1;
        c.barge_checks.insert(c.turns);
        let out = c.words(&json!({ "turn": c.turns, "text": "请等一下。", "sound": "Speech" }));
        assert!(
            !out.iter()
                .any(|e| matches!(e, Effect::ToAgent(m) if m["method"] == "session/cancel")),
            "{out:?}"
        );
        // A final "别说了" tagged as music is a turn, not a sound.
        let mut c = call();
        let out = c.words(&json!({ "turn": 1, "text": "别说了。", "sound": "BGM" }));
        assert!(
            out.iter().any(|e| matches!(e, Effect::Prompt { .. })),
            "{out:?}"
        );
        // What the music itself makes of it: it goes on.
        for text in ["Mm.", "Ba baby你。", "一忘别。", "Stopwatch."] {
            assert!(!barge(text), "{text:?}");
        }
        assert!(stop_phrase("等等，我想想").is_some());
        assert!(!stop_phrase("停车场在哪").is_some());
        assert!(!stop_phrase("unstoppable").is_some());
    }

    #[test]
    fn a_recognizers_punctuation_alone_is_nothing() {
        for t in [".", "。", "…", " ? ", "[noise]"] {
            assert!(is_stt_noise_artifact(t), "{t:?}");
        }
        for t in ["好", "OK.", "3"] {
            assert!(!is_stt_noise_artifact(t), "{t:?}");
        }
    }

    #[test]
    fn the_agents_own_words_heard_over_its_voice_are_its_echo() {
        let said = "好的，我看了一下。今天下午三点你要去看牙医，回来以后把读书清单整理一下。";
        assert!(echo_overlap("今天下午三点你要去看牙", said) >= 0.6);
        assert!(
            echo_overlap("今天下午三点你要去看压一", said) >= 0.6,
            "a slip or two"
        );
        assert!(echo_overlap("等一下，先别说了", said) < 0.3);
        assert!(
            echo_overlap(
                "Wait, stop for a second",
                "Sure. At three this afternoon you see the dentist."
            ) < 0.3
        );
        assert!(
            echo_overlap(
                "you see the dentist",
                "Sure. At three this afternoon you see the dentist."
            ) >= 0.6
        );
    }

    #[test]
    fn soft_words_over_its_voice_stop_it_and_are_the_persons_turn() {
        let sent = |out: &[Effect]| out.iter().any(|e| matches!(e, Effect::Prompt { .. }));
        let stopped = |out: &[Effect]| {
            out.iter().any(|e| {
                matches!(e, Effect::Notify(m, p) if *m == "_webacp/voice/barge" && p["action"] == "interrupt")
            })
        };
        let mut c = call();
        let id = prompted(&mut c);
        c.agent_said(&chunk(
            "s1",
            "好的，我看了一下。今天下午三点你要去看牙医，回来以后把读书清单整理一下。",
        ));
        c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }),
        );
        // Its own words come back softly, a sound, a lone "嗯": nothing.
        for (text, sound) in [
            ("今天下午三点你要去看牙医", "Speech"),
            ("Mm.", "BGM"),
            ("嗯。", "Speech"),
        ] {
            c.apply(vec![Heard::Quiet {
                audio: vec![0; 16_000],
            }]);
            let turn = c.turns;
            let out = c.words(&json!({ "turn": turn, "text": text, "sound": sound }));
            assert!(!sent(&out) && !stopped(&out), "{text:?} {out:?}");
        }
        // The person, softly: its voice stops, and what they said is their turn.
        c.apply(vec![Heard::Quiet {
            audio: vec![0; 16_000],
        }]);
        let turn = c.turns;
        let out =
            c.words(&json!({ "turn": turn, "text": "等一下，先停一下。", "sound": "Speech" }));
        assert!(stopped(&out) && sent(&out), "{out:?}");
    }

    #[test]
    fn what_it_said_before_asking_or_a_tool_is_said_now() {
        let mut c = call();
        c.queue
            .push_back(("帮我看看文件夹".into(), Some("zh".into())));
        let _ = c.flush();
        let said = c.agent_said(&chunk("s1", "我需要先运行一个命令，可以吗？"));
        assert!(
            said.iter()
                .any(|e| matches!(e, Effect::Say(p) if p["more"] == true))
        );
        let asked = c.agent_said(
            &json!({ "jsonrpc": "2.0", "id": 4, "method": "session/request_permission",
            "params": { "sessionId": "s1", "toolCall": { "toolCallId": "t1" }, "options": [] } }),
        );
        assert!(
            asked
                .iter()
                .any(|e| matches!(e, Effect::Say(p) if p["flush"] == true && p["more"] == true)),
            "{asked:?}"
        );
    }
}
