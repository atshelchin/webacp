//! A call's ear (PROTOCOL.md §3.8.1, DESIGN.md §18.8): what the page's
//! microphone hears, 16 kHz, frame by frame. Only a person's voice counts
//! (Silero VAD over the room's steady noise); a pause as long as the person
//! chose ends their turn (longer when they think while they talk); talking
//! over the agent ducks its voice, then takes the floor.
//!
//! No clock of its own: time is the audio heard (32 ms a frame), so the same
//! audio always gives the same turns, and a page that sends in bursts is
//! heard as it spoke.
//!
//! The thresholds were measured with real recordings in genui's
//! `tools/vad-eval` (genui `docs/voice-interruption.md` §4.7), where this
//! logic was first written (in the page). One rule of the page's is not
//! here: it sent long pauses shortened (less to upload). Heard here, the
//! splices only hurt: with pauses over 0.8 s cut to 0.5 s, Parakeet (and
//! sherpa-onnx's reference alike) lost the sentence after the pause in a
//! quarter of the turns; whole, in none.

use super::silero::{CHUNK, RATE, Silero};

/// Milliseconds of audio in one frame (Silero's 512 samples).
const FRAME_MS: f64 = 32.0;
const PER_MS: f64 = RATE as f64 / 1000.0;

/// The level the turn detector hears (and a barge-in needs when no voice plays).
pub const VOICE_IN: f32 = 0.08;
/// A level over this while the agent holds the floor: the person may be talking over it.
pub const BARGE_IN: f32 = 0.12;
/// Voice over the threshold this long (summed, short gaps allowed): the person has the floor.
const BARGE_CONFIRM_MS: f64 = 200.0;
/// Quiet this long before that: only a sound (a knock); the voice comes back up.
const BARGE_RELEASE_MS: f64 = 240.0;
/// After the agent's voice starts, this long only learns its echo.
const BARGE_GRACE_MS: f64 = 250.0;
/// Maximum echo floor learned during the initial grace window so user onset
/// speech cannot permanently saturate the barge threshold.
const BARGE_GRACE_MAX_ECHO: f32 = 0.22;
/// Inter-sentence silence shorter than this keeps the echo model hot without
/// re-entering the initial grace window.
const BARGE_GAP_MS: f64 = 500.0;
/// Sustained speech duration after barge interrupt before emitting a hard commit
/// (skipping pause/resume backchannel recovery).
const BARGE_HARD_COMMIT_MS: f64 = 800.0;
/// For this long after its voice stopped (a pause between its sentences, a tool it runs between them) a
/// sound must be as loud as over its voice to count: the room still rings, the speaker's tail comes back.
/// Measured on a laptop's own speakers: the tails were 0.085-0.097, over VOICE_IN; a person cutting in, 0.84.
const BARGE_AFTER_VOICE_MS: f64 = 10_000.0;
/// The threshold stays this many times over the echo the mic still hears …
const ECHO_MARGIN: f32 = 2.0;
/// … held at its peak, fading with this time constant …
const ECHO_TAU_MS: f64 = 1500.0;
/// … rising at most this fast (dB a second) after the grace: a person who
/// starts softly is not taken for the echo …
const ECHO_RISE_DB_S: f64 = 24.0;
/// … and never needing more than this.
const BARGE_MAX: f32 = 0.45;
/// After the agent's voice stops, its echo in the room: the turn detector waits this long.
const ECHO_TAIL_MS: f64 = 250.0;
/// Silero VAD: a voice starts at this chance …
const SPEECH_ON: f32 = 0.6;
/// … and goes on while it stays over this …
const SPEECH_OFF: f32 = 0.35;
/// … and must stand this far over the room's steady noise.
const SILERO_MARGIN: f32 = 1.25;
/// Less voice than this in a turn: nothing to send (a cough, a word from the next room).
const MIN_SPEECH_MS: f64 = 200.0;
/// A turn starts this long before the person started talking …
const PREFIX_S: f64 = 0.4;
/// … and ends this long after their last word.
const SUFFIX_S: f64 = 0.3;
/// One turn is at most this long …
pub const MAX_S: f64 = 300.0;
/// … and past this, its next short pause ends it.
const SOFT_S: f64 = MAX_S - 30.0;
const SPLIT_PAUSE_S: f64 = 0.4;
/// Shorter pause before testing a wake-word candidate while the agent is speaking.
const WAKE_SILENCE_MS: f64 = 480.0;
/// Speech under the cut-in threshold while the agent talks (a person speaking softly): heard to its end (this
/// much quiet) …
const QUIET_END_MS: f64 = 600.0;
/// … if it lasted this long, then judged by its words (`Heard::Quiet`) …
const QUIET_MIN_MS: f64 = 500.0;
/// … over this many times the echo still heard (a soft voice on a laptop's own speakers was 1.6 times it;
/// what of its echo gets over this is told apart by its words).
const QUIET_ECHO_MARGIN: f32 = 1.3;
/// Early wake-word probe threshold while the speaker may still be continuing.
const WAKE_PROBE_MS: f64 = 640.0;
const MAX_WAKE_WINDOW_MS: f64 = 12_000.0;
/// Nobody talking this long: what was heard is dropped (no minutes of silence kept).
const FORCE_RESTART_S: f64 = 120.0;
/// The default pause that ends a turn.
pub const END_SILENCE_MS: f64 = 1500.0;
/// Past this much talking in one turn (seconds), they are telling something.
const PATIENCE_AFTER_S: f64 = 3.0;
/// A pause this long that they go on from: they think while they talk.
const HESITATION_MS: f64 = 500.0;
/// Each turn answered aloud without them going on: the learned extra wait shrinks by this.
const SETTLE_STEP_MS: f64 = 50.0;
/// At these shares of the pause that would end the turn, what was said is heard early
/// (`Heard::Early`): a plain question may end the turn at the first, a finished sentence at the second.
const EARLY_SHARES: [f64; 2] = [0.3, 0.5];
/// Less talking than this is never ended early.
const EARLY_MIN_SPEECH_MS: f64 = 300.0;
/// While they talk, what they have said so far is heard this often (`Heard::Partial`) …
const PARTIAL_EVERY_MS: f64 = 700.0;
/// … for turns up to this long (longer ones show their words when they end).
const PARTIAL_MAX_S: f64 = 30.0;
/// "While they talk": voice within this long.
const PARTIAL_TALKING_MS: f64 = 250.0;

/// How long to wait for the person to finish, all from the pause they chose:
/// never shorter than it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Patience {
    pub end_silence_ms: f64,
    per_second_ms: f64,
    hesitation_step_ms: f64,
    turn_max_ms: f64,
    /// Talking again this soon after their words went out (before the
    /// agent's voice): they were cut off …
    resume_ms: f64,
    /// … and later turns wait this much longer, up to `max_end_ms`.
    cut_off_step_ms: f64,
    max_end_ms: f64,
}

impl Patience {
    pub fn new(pause_ms: f64) -> Patience {
        let base = pause_ms.max(500.0);
        Patience {
            end_silence_ms: base,
            per_second_ms: base / 20.0,
            hesitation_step_ms: base / 4.0,
            turn_max_ms: base * 2.5,
            resume_ms: (base * 2.0).max(2000.0),
            cut_off_step_ms: base / 4.0,
            max_end_ms: base * 2.0,
        }
    }
}

/// Only a person's voice counts: Silero decides, and the level must stand
/// over the room's steady noise (followed down at once, up slowly).
#[derive(Default)]
struct Gate {
    floor: f32,
    on: bool,
}

impl Gate {
    fn feed(&mut self, level: f32, speech: f32) -> f32 {
        let tau = if level < self.floor { 300.0 } else { 4000.0 };
        self.floor += (level - self.floor) * (1.0 - (-FRAME_MS / tau).exp()) as f32;
        self.on = speech >= if self.on { SPEECH_OFF } else { SPEECH_ON };
        if self.on && level > self.floor * SILERO_MARGIN {
            level
        } else {
            0.0
        }
    }
}

/// Notices someone starting and then stopping talking.
struct Turns {
    speaking: u32,
    streak: f64,
    quiet_since: Option<f64>,
    voiced_at: f64,
    voiced_ms: f64,
    heard: bool,
    started_at: f64,
    silence_ms: f64,
    patience: Patience,
}

impl Turns {
    fn new(silence_ms: f64, patience: Patience) -> Turns {
        Turns {
            speaking: 0,
            streak: 0.0,
            quiet_since: None,
            voiced_at: 0.0,
            voiced_ms: 0.0,
            heard: false,
            started_at: 0.0,
            silence_ms,
            patience,
        }
    }

    /// True when they have finished a turn.
    fn feed(&mut self, level: f32, now: f64) -> bool {
        if level > VOICE_IN {
            // Going on after a long pause: they think while they talk; wait longer.
            if self.heard
                && let Some(q) = self.quiet_since
                && now - q >= HESITATION_MS
            {
                self.silence_ms = self
                    .patience
                    .turn_max_ms
                    .min(self.silence_ms + self.patience.hesitation_step_ms);
            }
            if self.speaking == 0 {
                self.streak = now;
            } else {
                self.voiced_ms += now - self.voiced_at;
            }
            self.voiced_at = now;
            self.speaking += 1;
            self.quiet_since = None;
            if self.speaking >= 4 && !self.heard {
                // four frames (128 ms) of voice, not a click
                self.heard = true;
                self.started_at = self.streak;
            }
            return false;
        }
        self.speaking = 0;
        if !self.heard {
            return false;
        }
        let since = *self.quiet_since.get_or_insert(now);
        now - since > self.wait()
    }

    /// The pause that ends this turn now: longer the longer they have talked.
    fn wait(&self) -> f64 {
        let telling =
            (self.voiced_ms / 1000.0 - PATIENCE_AFTER_S).max(0.0) * self.patience.per_second_ms;
        self.silence_ms
            .max(self.patience.turn_max_ms.min(self.silence_ms + telling))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    Duck,
    Release,
    Interrupt,
}

/// Notices the person talking over the agent: the first loud frame ducks
/// its voice, 200 ms of voice (gaps summed) takes the floor, 200 ms of quiet
/// before that lets the voice back up. While its voice plays, what the mic
/// still hears of it (the echo the browser did not cancel) raises the
/// threshold, slowly.
#[derive(Default)]
struct Barge {
    playing_since: Option<f64>,
    /// When its voice last played.
    played_at: Option<f64>,
    stopped_at: Option<f64>,
    echo: f32,
    ducked: bool,
    voiced: f64,
    quiet: f64,
    playing: bool,
    started_at: f64,
}

impl Barge {
    fn threshold(&self, now: f64) -> f32 {
        let lately = self
            .played_at
            .is_some_and(|at| now - at < BARGE_AFTER_VOICE_MS);
        let base = if self.playing || lately || self.echo > VOICE_IN / ECHO_MARGIN {
            BARGE_IN
        } else {
            VOICE_IN
        };
        let eff_echo = if self.ducked {
            self.echo * 0.5
        } else {
            self.echo
        };
        BARGE_MAX.min(base.max(eff_echo * ECHO_MARGIN))
    }

    fn feed(&mut self, level: f32, now: f64, playing: bool) -> Option<Verdict> {
        let dt = FRAME_MS;
        self.echo *= (-dt / ECHO_TAU_MS).exp() as f32;
        self.playing = playing;
        if !playing {
            let stopped = *self.stopped_at.get_or_insert(now);
            if now - stopped >= BARGE_GAP_MS {
                self.playing_since = None;
            }
        } else {
            self.stopped_at = None;
            self.played_at = Some(now);
            if self.playing_since.is_none() {
                self.playing_since = Some(now);
            }
        }
        let threshold = self.threshold(now);
        if !self.ducked {
            // Its own voice starting: learn how much comes back, judge nothing.
            if let Some(since) = self.playing_since
                && now - since < BARGE_GRACE_MS
            {
                self.echo = self.echo.max(level.min(BARGE_GRACE_MAX_ECHO));
                return None;
            }
            if level <= threshold {
                if playing {
                    let rise = 10f64.powf(ECHO_RISE_DB_S * dt / 20_000.0) as f32;
                    let from = self.echo.max(VOICE_IN / ECHO_MARGIN);
                    self.echo = self.echo.max(level.min(from * rise));
                }
                return None;
            }
            tracing::debug!(
                level,
                threshold,
                echo = self.echo,
                playing,
                since = self.playing_since.map(|s| now - s),
                "barge: over the threshold"
            );
            self.ducked = true;
            self.voiced = dt;
            self.quiet = 0.0;
            self.started_at = now - dt;
            return Some(if self.voiced >= BARGE_CONFIRM_MS {
                self.take()
            } else {
                Verdict::Duck
            });
        }
        if level > threshold {
            self.voiced += dt;
            self.quiet = 0.0;
            return (self.voiced >= BARGE_CONFIRM_MS).then(|| self.take());
        }
        self.quiet += dt;
        if self.quiet < BARGE_RELEASE_MS {
            return None;
        }
        self.ducked = false;
        Some(Verdict::Release)
    }

    fn reset(&mut self) {
        self.ducked = false;
        self.voiced = 0.0;
        self.quiet = 0.0;
    }

    fn take(&mut self) -> Verdict {
        self.reset();
        Verdict::Interrupt
    }
}

/// Who holds the floor while a frame was heard.
#[derive(Debug, Clone, Copy, Default)]
pub struct Floor {
    /// The page was playing the agent's voice.
    pub playing: bool,
    /// The agent holds the floor: its voice is on (or the next sentence is
    /// coming), or it prepares its reply (not when it works with a tool:
    /// then what the person says waits for its turn to end).
    pub agent: bool,
}

/// How the person takes the floor while the agent holds it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BargeMode {
    /// Duck then interrupt on sustained speech over estimated echo.
    #[default]
    Natural,
    /// Ignore raw barge audio; transcribe utterances during playback and interrupt only on a wake word.
    Wake,
    /// Only an explicit tap interrupts.
    Tap,
}

/// What the ear noticed.
#[derive(Debug, Clone, PartialEq)]
pub enum Heard {
    /// The person started talking (true), or what they said turned out to
    /// be nothing (false: a cough, a knock).
    Hearing(bool),
    /// Someone may be talking over the agent: lower its voice …
    Duck,
    /// … only a sound: back up.
    Release,
    /// Speech too soft to cut in, heard while the agent talked, from its start to its end: the caller
    /// hears its words, and if they are the person's (not the agent's own, not a sound) the agent stops.
    Quiet { audio: Vec<i16> },
    /// Early utterance slice sent during ongoing speech in `BargeMode::Wake`
    /// without resetting the active recording buffer.
    WakeProbe { audio: Vec<i16> },
    /// An utterance captured while the agent held the floor in `BargeMode::Wake`,
    /// sent for wake-word verification before interrupting.
    Candidate { audio: Vec<i16> },
    /// The person took the floor: the agent's voice and turn stop.
    /// `continued`: they were going on with what they had just said.
    Interrupt { continued: bool },
    /// Sustained post-interrupt speech confirmed a real barge-in (not a cough/backchannel).
    CommitBarge,
    /// The person finished a turn: their words (16 kHz, long pauses cut short).
    Turn { audio: Vec<i16> },
    /// They paused (`tier` 0 or 1 of `EARLY_SHARES`): their words so far, to end the turn now if they
    /// sound finished (`Ear::end_early` with `utterance` and `mark`).
    Early {
        audio: Vec<i16>,
        utterance: u64,
        mark: usize,
        tier: u8,
    },
    /// Their words so far, while they talk (live captions).
    Partial { audio: Vec<i16>, utterance: u64 },
}

impl Heard {
    /// For logs (no audio).
    pub fn name(&self) -> &'static str {
        match self {
            Heard::Hearing(true) => "hearing",
            Heard::Hearing(false) => "nothing",
            Heard::Duck => "duck",
            Heard::Release => "release",
            Heard::WakeProbe { .. } => "wake-probe",
            Heard::Candidate { .. } => "candidate",
            Heard::Quiet { .. } => "quiet",
            Heard::Interrupt { .. } => "interrupt",
            Heard::CommitBarge => "commit-barge",
            Heard::Turn { .. } => "turn",
            Heard::Early { .. } => "early",
            Heard::Partial { .. } => "partial",
        }
    }
}

pub struct Ear {
    silero: Silero,
    gate: Gate,
    barge: Barge,
    pub barge_mode: BargeMode,
    turns: Turns,
    wake_turns: Turns,
    wake_from: usize,
    wake_speech_ms: f64,
    wake_last_speech: usize,
    wake_probe_sent: bool,
    wake_ducked: bool,
    /// Soft speech over its voice under way: where it began in the take, its voiced time, its last voice
    /// (in the take), how long it has been quiet since, and the level it must stay over (set when it began:
    /// the echo estimate goes on learning, and would learn the soft voice itself).
    quiet: Option<(usize, f64, usize, f64, f32)>,
    barge_pending_commit: bool,
    patience: Patience,
    /// A pause ends a turn (false: only `tap` does).
    pub auto: bool,
    muted: bool,
    /// Samples not yet a whole frame.
    pending: Vec<f32>,
    /// Frames heard (the clock).
    frames: u64,
    /// What was heard since the turn began to be listened for.
    take: Vec<i16>,
    /// The person took the floor; only their turn's end is watched.
    person: bool,
    from: usize,
    speech_ms: f64,
    last_speech: usize,
    agent_at: f64,
    /// How much longer a pause ends their turn, learned from their cut-offs.
    learned: f64,
    /// When their last words went out, the agent not yet answering aloud.
    sent_at: Option<f64>,
    shown_heard: bool,
    out: Vec<Heard>,
    /// Counts the turns listened for: a word heard early or in part belongs to this one only.
    utterance: u64,
    /// The pause (`last_speech` when it began) heard early at, and the tiers sent for it.
    early_mark: usize,
    early_sent: u8,
    /// When their words so far were last heard.
    partial_at: f64,
}

impl Ear {
    pub fn new(pause_ms: f64) -> Ear {
        let patience = Patience::new(pause_ms);
        let wake_patience = Patience::new(WAKE_SILENCE_MS);
        Ear {
            silero: Silero::new(),
            gate: Gate::default(),
            barge: Barge::default(),
            barge_mode: BargeMode::Natural,
            turns: Turns::new(patience.end_silence_ms, patience),
            wake_turns: Turns::new(WAKE_SILENCE_MS, wake_patience),
            wake_from: 0,
            wake_speech_ms: 0.0,
            wake_last_speech: 0,
            wake_probe_sent: false,
            wake_ducked: false,
            quiet: None,
            barge_pending_commit: false,
            patience,
            auto: true,
            muted: false,
            pending: Vec::with_capacity(CHUNK),
            frames: 0,
            take: Vec::new(),
            person: false,
            from: 0,
            speech_ms: 0.0,
            last_speech: 0,
            agent_at: f64::NEG_INFINITY,
            learned: 0.0,
            sent_at: None,
            shown_heard: false,
            out: Vec::new(),
            utterance: 0,
            early_mark: usize::MAX,
            early_sent: 0,
            partial_at: 0.0,
        }
    }

    /// What the person has said so far in the turn under way (a barge-in checked against its words).
    pub fn turn_so_far(&self) -> Vec<i16> {
        self.so_far(self.take.len())
    }

    /// The turn under way was not the person (the agent's own voice coming back): forget it.
    pub fn drop_turn(&mut self) -> Vec<Heard> {
        self.listen();
        self.show();
        std::mem::take(&mut self.out)
    }

    /// The turn being listened for (see `Heard::Early`, `Heard::Partial`).
    pub fn utterance(&self) -> u64 {
        self.utterance
    }

    /// Someone is talking (a turn under way, not yet sent).
    pub fn hearing(&self) -> bool {
        self.turns.heard && !self.muted
    }

    /// Their words heard early (`Heard::Early`) sound finished: end the turn now, when it is still that
    /// one and they have not talked since. The caller has the words (no `Heard::Turn` follows).
    pub fn end_early(&mut self, utterance: u64, mark: usize) -> bool {
        if utterance != self.utterance
            || !self.hearing()
            || !self.auto
            || self.last_speech != mark
            || self.speech_ms < EARLY_MIN_SPEECH_MS
        {
            return false;
        }
        self.sent_at = Some(self.now());
        self.listen();
        // Their words go out as the caller's `heard`, not as "it was nothing".
        self.shown_heard = false;
        true
    }

    /// Their words so far, from a little before they began.
    fn so_far(&self, to: usize) -> Vec<i16> {
        let to = to.min(self.take.len());
        self.take[self.from.min(to)..to].to_vec()
    }

    /// While a turn is under way: hear it early at a pause, and in part while they talk.
    fn listen_ahead(&mut self, now: f64) {
        if !self.auto || self.muted {
            return;
        }
        let len = self.take.len();
        let pause = (len - self.last_speech.min(len)) as f64 / PER_MS;
        if pause < PARTIAL_TALKING_MS {
            let length = (len - self.from.min(len)) as f64 / PER_MS;
            if self.speech_ms >= EARLY_MIN_SPEECH_MS
                && now - self.partial_at >= PARTIAL_EVERY_MS
                && length <= PARTIAL_MAX_S * 1000.0
            {
                self.partial_at = now;
                let audio = self.so_far(len);
                self.out.push(Heard::Partial {
                    audio,
                    utterance: self.utterance,
                });
            }
            return;
        }
        if self.speech_ms < EARLY_MIN_SPEECH_MS {
            return;
        }
        if self.early_mark != self.last_speech {
            self.early_mark = self.last_speech;
            self.early_sent = 0;
        }
        let wait = self.turns.wait();
        for (tier, share) in EARLY_SHARES.iter().enumerate() {
            let bit = 1 << tier;
            if self.early_sent & bit == 0 && pause >= wait * share {
                self.early_sent |= bit;
                let to = self.last_speech + Self::samples(SUFFIX_S * 1000.0);
                let audio = self.so_far(to);
                self.out.push(Heard::Early {
                    audio,
                    utterance: self.utterance,
                    mark: self.last_speech,
                    tier: tier as u8,
                });
            }
        }
    }

    /// The pause the person chose: the turn under way waits as long as the next ones will.
    pub fn set_pause(&mut self, pause_ms: f64) {
        let patience = Patience::new(pause_ms);
        if patience == self.patience {
            return;
        }
        self.patience = patience;
        self.turns.patience = patience;
        // A turn under way only ever waits longer; the next ones wait as chosen.
        self.turns.silence_ms = if self.turns.heard {
            self.turns.silence_ms.max(self.end_wait())
        } else {
            self.end_wait()
        };
    }

    /// Muted: nothing is heard, what was is dropped.
    pub fn set_muted(&mut self, muted: bool) -> Vec<Heard> {
        if muted != self.muted {
            self.muted = muted;
            self.listen();
            self.unduck();
            self.show();
        }
        std::mem::take(&mut self.out)
    }

    /// The person's tap: what they said ends their turn. False when they had
    /// said nothing (the caller then stops the agent instead).
    pub fn tap(&mut self) -> (bool, Vec<Heard>) {
        let sent = !self.muted && self.turns.heard;
        if sent {
            self.send();
            self.show();
        }
        (sent, std::mem::take(&mut self.out))
    }

    /// Audio from the page (16 kHz mono) and who held the floor meanwhile.
    pub fn hear(&mut self, pcm: &[i16], floor: Floor) -> Vec<Heard> {
        for &s in pcm {
            self.pending.push(f32::from(s) / 32768.0);
            if self.pending.len() == CHUNK {
                let chunk = std::mem::replace(&mut self.pending, Vec::with_capacity(CHUNK));
                let p = self.silero.process(&chunk);
                let level = ((chunk.iter().map(|v| v * v).sum::<f32>() / CHUNK as f32).sqrt()
                    * 4.0)
                    .min(1.0);
                if !self.muted {
                    self.take.extend(
                        chunk
                            .iter()
                            .map(|v| (v * 32768.0).clamp(-32768.0, 32767.0) as i16),
                    );
                }
                self.step(level, p, floor);
            }
        }
        std::mem::take(&mut self.out)
    }

    /// Frames heard so far (32 ms each).
    pub fn frames(&self) -> u64 {
        self.frames
    }

    fn now(&self) -> f64 {
        self.frames as f64 * FRAME_MS
    }

    fn samples(ms: f64) -> usize {
        (ms * PER_MS).max(0.0) as usize
    }

    /// One frame: its level and Silero's chance it is speech.
    fn step(&mut self, level: f32, p: f32, floor: Floor) {
        self.frames += 1;
        let now = self.now();
        let speech = self.gate.feed(level, p);
        if self.muted {
            self.unduck();
            return;
        }
        if speech > VOICE_IN {
            self.speech_ms += FRAME_MS;
            self.last_speech = self.take.len();
        }
        self.judge(speech, now, floor);
        if self.barge_pending_commit
            && self.person
            && self.turns.heard
            && self.speech_ms >= BARGE_HARD_COMMIT_MS
        {
            self.barge_pending_commit = false;
            self.out.push(Heard::CommitBarge);
        }
        self.show();
    }

    fn judge(&mut self, level: f32, now: f64, floor: Floor) {
        // Answered aloud without them going on: their turns may end a little sooner again.
        if floor.playing && self.sent_at.take().is_some() {
            self.learned = (self.learned - SETTLE_STEP_MS).max(0.0);
        }
        if !self.person && floor.agent {
            self.agent_at = now;
            match self.barge_mode {
                BargeMode::Natural => match self.barge.feed(level, now, floor.playing) {
                    Some(Verdict::Interrupt) => {
                        self.quiet = None;
                        self.take_floor(now)
                    }
                    // Lowered, then back up: a voice that only now and then got over the threshold is
                    // still followed softly.
                    verdict => {
                        match verdict {
                            Some(Verdict::Duck) => self.out.push(Heard::Duck),
                            Some(Verdict::Release) => self.out.push(Heard::Release),
                            _ => {}
                        }
                        self.hear_quietly(level, now);
                    }
                },
                BargeMode::Tap => {}
                BargeMode::Wake => self.feed_wake(level, now, floor.playing),
            }
            return;
        }
        self.reset_wake();
        self.unduck();
        // Its voice stopped while someone spoke softly over it: what they said so far is judged now.
        if self.quiet.is_some() {
            self.end_quiet();
        }
        // Its voice still rings in the room for a moment.
        if !self.person && now - self.agent_at < ECHO_TAIL_MS {
            return;
        }
        let before = self.turns.heard;
        let over = self.turns.feed(level, now);
        if !before && self.turns.heard {
            let started = self.turns.started_at;
            self.from = self.start_of(now, started);
            self.continued(started);
        }
        if over && self.auto {
            return self.send();
        }
        let len = self.take.len();
        if !self.turns.heard {
            // Nobody talking: start again rather than keep minutes of silence.
            if len > Self::samples(FORCE_RESTART_S * 1000.0) {
                self.listen();
            }
        } else {
            self.listen_ahead(now);
            // One turn is at most MAX_S, ended at a pause near the end if there is one.
            let length = len - self.from;
            let pause = len - self.last_speech;
            if length > Self::samples(MAX_S * 1000.0)
                || (length > Self::samples(SOFT_S * 1000.0)
                    && pause >= Self::samples(SPLIT_PAUSE_S * 1000.0))
            {
                self.send();
            }
        }
    }

    /// While the agent talks: speech over its echo but under the cut-in threshold, followed to its end.
    fn hear_quietly(&mut self, level: f32, now: f64) {
        // Over what comes back of its own voice, by less than the cut-in threshold asks, and without its floor.
        let len = self.take.len();
        let Some((from, voiced, last, silent, floor)) = self.quiet.as_mut() else {
            let floor = VOICE_IN.max(self.barge.echo * QUIET_ECHO_MARGIN);
            if level > floor {
                self.quiet = Some((self.start_of(now, now), FRAME_MS, len, 0.0, floor));
            }
            return;
        };
        if level > *floor {
            *voiced += FRAME_MS;
            *last = len;
            *silent = 0.0;
        } else {
            *silent += FRAME_MS;
        }
        if *silent >= QUIET_END_MS || len - *from > Self::samples(MAX_WAKE_WINDOW_MS) {
            self.end_quiet();
        }
    }

    /// Soft speech over its voice ended: long enough, its words go to be judged.
    fn end_quiet(&mut self) {
        let Some((from, voiced, last, ..)) = self.quiet.take() else {
            return;
        };
        tracing::debug!(voiced, "soft speech over its voice ended");
        if voiced < QUIET_MIN_MS {
            return;
        }
        let to = (last + Self::samples(SUFFIX_S * 1000.0)).min(self.take.len());
        if to > from {
            self.out.push(Heard::Quiet {
                audio: self.take[from..to].to_vec(),
            });
        }
    }

    /// Where in the take a voice that began at `started` (a little before it).
    fn start_of(&self, now: f64, started: f64) -> usize {
        self.take
            .len()
            .saturating_sub(Self::samples(now - started + PREFIX_S * 1000.0))
    }

    /// The person talked over the agent: their turn is under way.
    fn take_floor(&mut self, now: f64) {
        let started = self.barge.started_at;
        let continued = self.continued(started);
        self.person = true;
        self.barge_pending_commit = true;
        self.turns = Turns::new(self.end_wait(), self.patience);
        self.turns.heard = true;
        self.turns.started_at = started;
        self.from = self.start_of(now, started);
        self.out.push(Heard::Interrupt { continued });
    }

    /// The person started talking at `at`: soon after their last words went
    /// out and before the agent answered aloud, they are going on with them.
    /// Their turn was ended too early: the next ones wait longer.
    fn continued(&mut self, at: f64) -> bool {
        let Some(sent) = self.sent_at.take() else {
            return false;
        };
        if at - sent > self.patience.resume_ms {
            return false;
        }
        self.learned += self.patience.cut_off_step_ms;
        self.turns.silence_ms = self.turns.silence_ms.max(self.end_wait());
        true
    }

    fn end_wait(&self) -> f64 {
        self.patience
            .max_end_ms
            .min(self.patience.end_silence_ms + self.learned)
    }

    /// Their turn is over: its words go out (unless there were none).
    fn send(&mut self) {
        if self.speech_ms < MIN_SPEECH_MS {
            return self.listen();
        }
        self.sent_at = Some(self.now());
        let to = (self.last_speech + Self::samples(SUFFIX_S * 1000.0))
            .max(self.from + RATE as usize / 2);
        let audio = self.take[self.from.min(self.take.len())..to.min(self.take.len())].to_vec();
        self.listen();
        self.out.push(Heard::Turn { audio });
    }

    /// Listen for the next turn.
    fn listen(&mut self) {
        self.utterance += 1;
        self.early_mark = usize::MAX;
        self.early_sent = 0;
        self.partial_at = self.now();
        self.take.clear();
        self.turns = Turns::new(self.end_wait(), self.patience);
        self.reset_wake();
        self.barge_pending_commit = false;
        self.person = false;
        self.from = 0;
        self.speech_ms = 0.0;
        self.last_speech = 0;
    }

    /// Promote an active wake capture (after a wake-word probe matched) into
    /// a normal person turn without discarding any audio already recorded.
    pub fn promote_wake_to_turn(&mut self) -> Vec<Heard> {
        let continued = self.continued(if self.wake_turns.heard {
            self.wake_turns.started_at
        } else {
            self.now()
        });
        self.barge_pending_commit = false;
        if self.wake_turns.heard && self.wake_from < self.take.len() {
            let started = self.wake_turns.started_at;
            self.person = true;
            self.turns = Turns::new(self.end_wait(), self.patience);
            self.turns.heard = true;
            self.turns.started_at = started;
            self.from = self.wake_from;
            self.speech_ms = self.wake_speech_ms;
            self.last_speech = self.wake_last_speech;
        }
        self.reset_wake_state();
        self.out.push(Heard::Interrupt { continued });
        self.show();
        std::mem::take(&mut self.out)
    }

    /// Restore playback volume after a wake probe or candidate was rejected.
    pub fn release_wake_duck(&mut self) -> Vec<Heard> {
        if self.wake_ducked {
            self.wake_ducked = false;
            self.out.push(Heard::Release);
        }
        std::mem::take(&mut self.out)
    }

    fn feed_wake(&mut self, level: f32, now: f64, playing: bool) {
        if level > VOICE_IN {
            self.wake_speech_ms += FRAME_MS;
            self.wake_last_speech = self.take.len();
        }
        let before = self.wake_turns.heard;
        let over = self.wake_turns.feed(level, now);
        if !before && self.wake_turns.heard {
            self.wake_from = self.start_of(now, self.wake_turns.started_at);
            self.wake_speech_ms = FRAME_MS * 4.0;
            self.wake_last_speech = self.take.len();
            self.wake_probe_sent = false;
            if playing && !self.wake_ducked {
                self.wake_ducked = true;
                self.out.push(Heard::Duck);
            }
        }
        if !self.wake_turns.heard {
            if self.take.len() > Self::samples(FORCE_RESTART_S * 1000.0) {
                self.take.clear();
                self.last_speech = 0;
            }
            return;
        }
        if !over
            && !self.wake_probe_sent
            && self.wake_speech_ms >= MIN_SPEECH_MS
            && now - self.wake_turns.started_at >= WAKE_PROBE_MS
        {
            self.wake_probe_sent = true;
            let to = self.take.len();
            let from = self.wake_from.min(to);
            if to > from {
                let audio = self.take[from..to].to_vec();
                self.out.push(Heard::WakeProbe { audio });
            }
        }
        let too_long =
            self.take.len().saturating_sub(self.wake_from) > Self::samples(MAX_WAKE_WINDOW_MS);
        if over || too_long {
            if self.wake_speech_ms >= MIN_SPEECH_MS {
                let to = (self.wake_last_speech + Self::samples(SUFFIX_S * 1000.0))
                    .max(self.wake_from + RATE as usize / 2);
                let audio = self.take[self.wake_from.min(self.take.len())..to.min(self.take.len())]
                    .to_vec();
                self.out.push(Heard::Candidate { audio });
            }
            self.reset_wake();
            self.take.clear();
            self.last_speech = 0;
        }
    }

    fn reset_wake_state(&mut self) {
        let p = Patience::new(WAKE_SILENCE_MS);
        self.wake_turns = Turns::new(WAKE_SILENCE_MS, p);
        self.wake_from = 0;
        self.wake_speech_ms = 0.0;
        self.wake_last_speech = 0;
        self.wake_probe_sent = false;
        self.wake_ducked = false;
    }

    fn reset_wake(&mut self) {
        let was_ducked = self.wake_ducked;
        self.reset_wake_state();
        if was_ducked {
            self.out.push(Heard::Release);
        }
    }

    fn unduck(&mut self) {
        if self.barge.ducked {
            self.barge.reset();
            self.out.push(Heard::Release);
        }
        if self.wake_ducked {
            self.wake_ducked = false;
            self.out.push(Heard::Release);
        }
    }

    /// Tell when the person starts talking, or what they said came to nothing.
    fn show(&mut self) {
        let heard = self.turns.heard && !self.muted;
        if heard != self.shown_heard {
            self.shown_heard = heard;
            if heard || !self.out.iter().any(|h| matches!(h, Heard::Turn { .. })) {
                self.out.push(Heard::Hearing(heard));
            }
        }
    }
}

#[cfg(test)]
mod tests;
