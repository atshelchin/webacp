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
const BARGE_RELEASE_MS: f64 = 200.0;
/// After the agent's voice starts, this long only learns its echo.
const BARGE_GRACE_MS: f64 = 250.0;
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
    echo: f32,
    ducked: bool,
    voiced: f64,
    quiet: f64,
    playing: bool,
    started_at: f64,
}

impl Barge {
    fn threshold(&self) -> f32 {
        let base = if self.playing || self.echo > VOICE_IN / ECHO_MARGIN {
            BARGE_IN
        } else {
            VOICE_IN
        };
        BARGE_MAX.min(base.max(self.echo * ECHO_MARGIN))
    }

    fn feed(&mut self, level: f32, now: f64, playing: bool) -> Option<Verdict> {
        let dt = FRAME_MS;
        self.echo *= (-dt / ECHO_TAU_MS).exp() as f32;
        self.playing = playing;
        if !playing {
            self.playing_since = None;
        } else if self.playing_since.is_none() {
            self.playing_since = Some(now);
        }
        let threshold = self.threshold();
        if !self.ducked {
            // Its own voice starting: learn how much comes back, judge nothing.
            if let Some(since) = self.playing_since
                && now - since < BARGE_GRACE_MS
            {
                self.echo = self.echo.max(level);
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
    /// The person took the floor: the agent's voice and turn stop.
    /// `continued`: they were going on with what they had just said.
    Interrupt { continued: bool },
    /// The person finished a turn: their words (16 kHz, long pauses cut short).
    Turn { audio: Vec<i16> },
}

pub struct Ear {
    silero: Silero,
    gate: Gate,
    barge: Barge,
    turns: Turns,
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
}

impl Ear {
    pub fn new(pause_ms: f64) -> Ear {
        let patience = Patience::new(pause_ms);
        Ear {
            silero: Silero::new(),
            gate: Gate::default(),
            barge: Barge::default(),
            turns: Turns::new(patience.end_silence_ms, patience),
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
        self.show();
    }

    fn judge(&mut self, level: f32, now: f64, floor: Floor) {
        // Answered aloud without them going on: their turns may end a little sooner again.
        if floor.playing && self.sent_at.take().is_some() {
            self.learned = (self.learned - SETTLE_STEP_MS).max(0.0);
        }
        if !self.person && floor.agent {
            self.agent_at = now;
            // The agent's own voice never counts as the person's turn: only a confirmed barge-in does.
            match self.barge.feed(level, now, floor.playing) {
                Some(Verdict::Duck) => self.out.push(Heard::Duck),
                Some(Verdict::Release) => self.out.push(Heard::Release),
                Some(Verdict::Interrupt) => self.take_floor(now),
                None => {}
            }
            return;
        }
        self.unduck();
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
        self.take.clear();
        self.turns = Turns::new(self.end_wait(), self.patience);
        self.person = false;
        self.from = 0;
        self.speech_ms = 0.0;
        self.last_speech = 0;
    }

    fn unduck(&mut self) {
        if self.barge.ducked {
            self.barge.reset();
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
mod tests {
    use super::*;

    fn barge_all(b: &mut Barge, levels: &[f32], playing: bool, t0: f64) -> Vec<Option<Verdict>> {
        levels
            .iter()
            .enumerate()
            .map(|(k, &l)| b.feed(l, t0 + k as f64 * FRAME_MS, playing))
            .collect()
    }

    fn rep(v: f32, n: usize) -> Vec<f32> {
        vec![v; n]
    }

    #[test]
    fn barge_ducks_then_interrupts_and_a_knock_lets_go() {
        let mut b = Barge::default();
        let out = barge_all(&mut b, &[rep(0.0, 20), rep(0.5, 20)].concat(), true, 0.0);
        assert_eq!(out.iter().position(|v| *v == Some(Verdict::Duck)), Some(20));
        let at = out
            .iter()
            .position(|v| *v == Some(Verdict::Interrupt))
            .unwrap();
        let ms = (at - 20 + 1) as f64 * FRAME_MS;
        assert!(
            (BARGE_CONFIRM_MS..BARGE_CONFIRM_MS + FRAME_MS).contains(&ms),
            "{ms}"
        );
        let mut knock = Barge::default();
        let k = barge_all(
            &mut knock,
            &[rep(0.0, 20), rep(0.7, 2), rep(0.0, 20)].concat(),
            true,
            0.0,
        );
        let k: Vec<_> = k.into_iter().flatten().collect();
        assert_eq!(k, vec![Verdict::Duck, Verdict::Release]);
    }

    #[test]
    fn barge_its_own_echo_is_learned_not_taken() {
        let mut grace = Barge::default();
        let n = (BARGE_GRACE_MS / FRAME_MS) as usize;
        assert!(
            barge_all(&mut grace, &rep(0.3, n), true, 0.0)
                .iter()
                .all(Option::is_none)
        );
        let mut echo = Barge::default();
        let ringing: Vec<f32> = (0..200)
            .map(|k| 0.1 + 0.1 * (k as f32 / 3.0).sin().abs())
            .collect();
        assert!(
            barge_all(&mut echo, &ringing, true, 0.0)
                .iter()
                .all(Option::is_none)
        );
        assert!(echo.threshold() > BARGE_IN);
        let louder = barge_all(&mut echo, &rep(0.6, 20), true, 200.0 * FRAME_MS);
        assert!(louder.contains(&Some(Verdict::Interrupt)));
    }

    #[test]
    fn barge_someone_starting_softly_is_not_taken_for_the_echo() {
        let mut b = Barge::default();
        let rising: Vec<f32> = (0..20).map(|k| 0.06 + 0.3 * k as f32 / 20.0).collect();
        let out = barge_all(
            &mut b,
            &[rep(0.02, 40), rising, rep(0.36, 30)].concat(),
            true,
            0.0,
        );
        let at = out
            .iter()
            .position(|v| *v == Some(Verdict::Interrupt))
            .expect("taken");
        assert!(at - 40 < 40);
    }

    #[test]
    fn barge_a_growing_echo_is_followed() {
        let louder: Vec<f32> = (0..125)
            .map(|k| (0.04 + 0.26 * k as f32 / 125.0) * (0.6 + 0.4 * (k as f32 / 2.0).sin().abs()))
            .collect();
        assert!(
            !barge_all(&mut Barge::default(), &louder, true, 0.0)
                .contains(&Some(Verdict::Interrupt))
        );
        let late = [rep(0.0, 15), louder].concat();
        assert!(
            !barge_all(&mut Barge::default(), &late, true, 0.0).contains(&Some(Verdict::Interrupt))
        );
    }

    #[test]
    fn gate_on_at_speech_on_held_to_speech_off() {
        let mut g = Gate::default();
        assert_eq!(g.feed(0.5, 0.05), 0.0);
        assert_eq!(g.feed(0.5, 0.9), 0.5);
        assert_eq!(g.feed(0.5, (SPEECH_ON + SPEECH_OFF) / 2.0), 0.5);
        assert_eq!(g.feed(0.5, SPEECH_OFF - 0.05), 0.0);
        assert_eq!(g.feed(0.5, (SPEECH_ON + SPEECH_OFF) / 2.0), 0.0);
        // A fan at 0.2: a voice at 0.3 still passes.
        let mut fan = Gate::default();
        for _ in 0..300 {
            fan.feed(0.2, 0.0);
        }
        assert!((0..10).all(|_| fan.feed(0.3, 0.95) > 0.0));
    }

    #[test]
    fn turns_a_pause_gone_on_from_waits_longer() {
        let mut t = Turns::new(END_SILENCE_MS, Patience::new(END_SILENCE_MS));
        let mut now = 0.0;
        let mut feed = |t: &mut Turns, level: f32, ms: f64| {
            let mut over = false;
            let end = now + ms;
            while now < end {
                over |= t.feed(level, now);
                now += FRAME_MS;
            }
            over
        };
        assert!(!feed(&mut t, 0.5, 300.0));
        assert!(!feed(&mut t, 0.0, 600.0));
        assert!(!feed(&mut t, 0.5, 300.0));
        assert_eq!(
            t.silence_ms,
            END_SILENCE_MS + Patience::new(END_SILENCE_MS).hesitation_step_ms
        );
        assert!(!feed(&mut t, 0.0, END_SILENCE_MS + 100.0));
        assert!(feed(&mut t, 0.0, 300.0));
    }

    #[test]
    fn patience_never_shorter_than_chosen() {
        for pause in [1000.0, 1500.0, 3000.0, 8000.0] {
            let p = Patience::new(pause);
            assert_eq!(p.end_silence_ms, pause);
            assert!(p.turn_max_ms > pause && p.max_end_ms > pause);
            assert_eq!(Turns::new(pause, p).wait(), pause);
        }
    }

    #[test]
    fn a_long_pause_is_sent_whole() {
        // Quiet, 1 s of words, 2 s to think, 1 s more, then the end of the turn (3 s pause chosen).
        let mut s = Script::new(3000.0);
        s.run(0.003, 0.01, 1000.0, NOBODY);
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.run(0.003, 0.01, 2000.0, NOBODY);
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.run(0.003, 0.01, 4000.0, NOBODY);
        let turns = s.turns();
        assert_eq!(turns.len(), 1);
        let secs = turns[0] as f64 / 16_000.0;
        assert!(
            (4.6..4.8).contains(&secs),
            "0.4 s before, 4 s, 0.3 s after: {secs}"
        );
    }

    /// The whole ear on frames whose level and chance are given (Silero not run).
    struct Script {
        ear: Ear,
        heard: Vec<(f64, Heard)>,
    }

    impl Script {
        fn new(pause: f64) -> Script {
            Script {
                ear: Ear::new(pause),
                heard: Vec::new(),
            }
        }
        fn run(&mut self, level: f32, p: f32, ms: f64, floor: Floor) {
            for _ in 0..(ms / FRAME_MS).round() as usize {
                self.ear
                    .take
                    .extend(std::iter::repeat_n((level * 8192.0) as i16, CHUNK));
                self.ear.step(level, p, floor);
                let now = self.ear.now();
                self.heard.extend(self.ear.out.drain(..).map(|h| (now, h)));
            }
        }
        fn turns(&self) -> Vec<usize> {
            self.heard
                .iter()
                .filter_map(|(_, h)| match h {
                    Heard::Turn { audio } => Some(audio.len()),
                    _ => None,
                })
                .collect()
        }
    }

    const NOBODY: Floor = Floor {
        playing: false,
        agent: false,
    };
    const SPEAKING: Floor = Floor {
        playing: true,
        agent: true,
    };

    #[test]
    fn a_turn_ends_after_the_chosen_pause_and_keeps_only_the_words() {
        let mut s = Script::new(1500.0);
        s.run(0.003, 0.01, 2000.0, NOBODY);
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.run(0.003, 0.01, 1400.0, NOBODY);
        assert!(s.turns().is_empty(), "not before the pause is over");
        s.run(0.003, 0.01, 300.0, NOBODY);
        let turns = s.turns();
        assert_eq!(turns.len(), 1);
        // ~0.4 s before, 1 s of words, 0.3 s after.
        let secs = turns[0] as f64 / 16_000.0;
        assert!((1.5..1.9).contains(&secs), "{secs}");
        assert_eq!(s.heard.first().map(|h| &h.1), Some(&Heard::Hearing(true)));
    }

    #[test]
    fn a_longer_pause_chosen_waits_for_the_thought() {
        let mut quick = Script::new(1500.0);
        let mut slow = Script::new(3000.0);
        for s in [&mut quick, &mut slow] {
            s.run(0.4, 0.95, 1000.0, NOBODY);
            s.run(0.003, 0.01, 2500.0, NOBODY);
            s.run(0.4, 0.95, 1000.0, NOBODY);
            s.run(0.003, 0.01, 4000.0, NOBODY);
        }
        assert_eq!(quick.turns().len(), 2);
        assert_eq!(slow.turns().len(), 1);
    }

    #[test]
    fn a_shorter_pause_chosen_before_they_talk_is_kept_during_a_turn_only_longer() {
        let mut s = Script::new(END_SILENCE_MS);
        s.ear.set_pause(1000.0);
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.ear.set_pause(500.0);
        s.run(0.003, 0.01, 1100.0, NOBODY);
        assert_eq!(
            s.turns().len(),
            1,
            "1 s chosen before: their turn ends after 1 s, not 1.5 s nor 0.5 s"
        );
    }

    #[test]
    fn a_cough_is_nothing() {
        let mut s = Script::new(1500.0);
        s.run(0.4, 0.95, 128.0, NOBODY);
        s.run(0.003, 0.01, 3000.0, NOBODY);
        assert!(s.turns().is_empty());
        let shown: Vec<_> = s.heard.iter().map(|h| h.1.clone()).collect();
        assert_eq!(shown, vec![Heard::Hearing(true), Heard::Hearing(false)]);
    }

    #[test]
    fn talking_over_the_agent_ducks_then_takes_the_floor_and_the_words_go_out() {
        let mut s = Script::new(1500.0);
        s.run(0.05, 0.1, 1000.0, SPEAKING); // its echo, faint
        s.run(0.5, 0.95, 160.0, SPEAKING);
        assert!(s.heard.iter().any(|h| h.1 == Heard::Duck));
        s.run(0.5, 0.95, 800.0, SPEAKING);
        assert!(
            s.heard
                .iter()
                .any(|h| h.1 == Heard::Interrupt { continued: false })
        );
        // The agent stopped: the floor is theirs.
        s.run(0.003, 0.01, 1700.0, NOBODY);
        let turns = s.turns();
        assert_eq!(turns.len(), 1);
        assert!(
            turns[0] as f64 / 16_000.0 > 1.0,
            "from just before they began"
        );
    }

    #[test]
    fn the_agents_echo_is_never_the_persons_turn() {
        let mut s = Script::new(1500.0);
        let echo: Vec<f32> = (0..300)
            .map(|k| 0.1 + 0.08 * (k as f32 / 3.0).sin().abs())
            .collect();
        for l in echo {
            s.run(l, 0.9, FRAME_MS, SPEAKING);
        }
        s.run(0.003, 0.01, 3000.0, NOBODY);
        assert!(s.turns().is_empty());
        assert!(
            !s.heard
                .iter()
                .any(|h| matches!(h.1, Heard::Interrupt { .. }))
        );
    }

    #[test]
    fn going_on_right_after_the_words_went_out_is_a_continuation() {
        let mut s = Script::new(1500.0);
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.run(0.003, 0.01, 1700.0, NOBODY);
        assert_eq!(s.turns().len(), 1);
        // The agent prepares its reply (no voice yet); they go on.
        let thinking = Floor {
            playing: false,
            agent: true,
        };
        s.run(0.003, 0.01, 300.0, thinking);
        s.run(0.4, 0.95, 400.0, thinking);
        assert!(
            s.heard
                .iter()
                .any(|h| h.1 == Heard::Interrupt { continued: true })
        );
        assert!(s.ear.learned > 0.0, "later turns wait longer");
    }

    #[test]
    fn minutes_of_silence_are_not_kept() {
        let mut s = Script::new(1500.0);
        s.run(0.003, 0.01, 125_000.0, NOBODY);
        assert!(s.ear.take.len() < 16_000 * 10);
    }

    #[test]
    fn a_tap_ends_the_turn_when_auto_is_off() {
        let mut s = Script::new(1500.0);
        s.ear.auto = false;
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.run(0.003, 0.01, 10_000.0, NOBODY);
        assert!(s.turns().is_empty());
        let (sent, out) = s.ear.tap();
        assert!(sent);
        assert!(out.iter().any(|h| matches!(h, Heard::Turn { .. })));
    }

    #[test]
    fn real_audio_through_silero() {
        // The ear end to end, Silero included: the test signal's voiced
        // part then silence; whatever it decides, it never panics and the
        // clock follows the audio.
        let x = super::super::silero::tests::signal();
        let pcm: Vec<i16> = x.iter().map(|v| (v * 32767.0) as i16).collect();
        let mut ear = Ear::new(1000.0);
        ear.hear(&pcm[..1000], NOBODY);
        ear.hear(&pcm[1000..], NOBODY);
        assert_eq!(ear.frames as usize, pcm.len() / CHUNK);
    }
}
