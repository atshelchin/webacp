//! The speech program (`docs/DESIGN.md` §18.2, §18.4): requests on
//! standard input, events on standard output, one JSON object per line.
//!
//! - The reading thread cuts `say` text into sentences as it arrives and
//!   queues them per stream.
//! - One synthesis thread speaks the queued sentences in order, sending
//!   each piece of audio as soon as it is made, so the next sentence is
//!   being made while the page plays this one. `stop` drops a stream's
//!   queue and ends the sentence being made before its next piece.
//! - One recognition thread, so a voice message never waits behind speech.
//! - Ten minutes without a request, the program exits (webacp starts it
//!   again when needed), giving back the memory the models hold.

use std::collections::{HashMap, VecDeque};
use std::io::BufRead as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;

use crate::audio::{self, Resampler};
use crate::catalog::Catalog;
use crate::engine::{self, Recognizer, Synthesizer};
use crate::proto::{Event, Request};
use crate::text::{self, Splitter};

/// The rate of all speech sent out.
pub const RATE: u32 = 24_000;
/// At most this much audio per `audio` event (longer pieces are split).
const PIECE: usize = RATE as usize;
/// Audio goes out as soon as the engine gives it, once there is at least
/// this much (40 ms): frame-by-frame engines start sounding within their
/// first frame.
const MIN_PIECE: usize = RATE as usize / 25;
const FADE_IN_SAMPLES: usize = (RATE as usize * 6) / 1000;
const FADE_OUT_SAMPLES: usize = (RATE as usize * 8) / 1000;
const BATCH_PAUSE_SAMPLES: usize = (RATE as usize * 140) / 1000;
const GAIN_PROBE_SAMPLES: usize = (RATE as usize * 150) / 1000;
const MAX_COALESCE_CHARS: usize = 420;
const IDLE: Duration = Duration::from_secs(600);

fn emit(event: &Event) {
    write_event(&mut std::io::stdout().lock(), event);
}

fn write_event(out: &mut impl std::io::Write, event: &Event) {
    let line = serde_json::to_string(event).expect("events serialize");
    // webacp gone: nothing to do but leave.
    if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
        std::process::exit(0);
    }
}

#[derive(Debug)]
struct Sentence {
    text: String,
    lang: String,
    voice: String,
}

#[derive(Default)]
struct Stream {
    splitter: Splitter,
    queue: VecDeque<Sentence>,
    /// Multilingual fallback voice locked for this reply to avoid mid-reply speaker hopping.
    sticky_voice: Option<String>,
    /// `more: false` has come.
    finished: bool,
    seq: u64,
    /// Number of synthesis batches dispatched on this stream (used for seed offset, pause, RMS).
    batches: u64,
    /// Voiced RMS level from batch 0 for inter-batch loudness matching.
    ref_rms: Option<f32>,
    /// Being spoken now (the synthesis thread holds a sentence of it).
    busy: bool,
}

#[derive(Default)]
struct Speech {
    streams: HashMap<String, Stream>,
    /// Streams in the order their text came, for fairness.
    order: VecDeque<String>,
}

impl Speech {
    // Only the single synthesis thread can mark a stream busy. If the
    // reader stopped it and reused its name, the new stream is still idle
    // until this sentence returns. No need to retain stopped names.
    fn active(&mut self, name: &str) -> Option<&mut Stream> {
        self.streams.get_mut(name).filter(|s| s.busy)
    }

    fn remove(&mut self, name: &str) {
        self.streams.remove(name);
        self.order.retain(|n| n != name);
    }

    fn schedule(&mut self, name: String) {
        if !self.order.contains(&name) {
            self.order.push_back(name);
        }
    }
}

struct Shared {
    speech: Mutex<Speech>,
    wake: Condvar,
    catalog: Catalog,
    models: PathBuf,
    last: AtomicU64,
    start: Instant,
}

impl Shared {
    fn new(models: PathBuf) -> Self {
        Self {
            speech: Mutex::new(Speech::default()),
            wake: Condvar::new(),
            catalog: Catalog::builtin(),
            models,
            last: AtomicU64::new(0),
            start: Instant::now(),
        }
    }

    fn touch(&self) {
        self.last
            .store(self.start.elapsed().as_secs(), Ordering::Relaxed);
    }
}

pub fn run(models: PathBuf) -> Result<(), String> {
    let shared = Arc::new(Shared::new(models));
    emit(&Event::Ready {
        version: env!("CARGO_PKG_VERSION").to_string(),
    });

    {
        let shared = shared.clone();
        std::thread::Builder::new()
            .name("synthesis".into())
            .spawn(move || synthesis(shared))
            .map_err(|e| e.to_string())?;
    }
    let (stt_tx, stt_rx) = mpsc::channel::<Request>();
    {
        let shared = shared.clone();
        std::thread::Builder::new()
            .name("recognition".into())
            .spawn(move || recognition(shared, stt_rx))
            .map_err(|e| e.to_string())?;
    }
    {
        let shared = shared.clone();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_secs(30));
                let idle = shared
                    .start
                    .elapsed()
                    .as_secs()
                    .saturating_sub(shared.last.load(Ordering::Relaxed));
                let busy = shared
                    .speech
                    .lock()
                    .unwrap()
                    .streams
                    .values()
                    .any(|s| s.busy || !s.queue.is_empty());
                if idle >= IDLE.as_secs() && !busy {
                    std::process::exit(0);
                }
            }
        });
    }

    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        shared.touch();
        let request: Request = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                emit(&Event::Error {
                    stream: None,
                    id: None,
                    message: format!("bad request: {e}"),
                });
                continue;
            }
        };
        match request {
            Request::Say {
                stream,
                text,
                lang,
                voice,
                more,
                flush,
                others,
            } => say(&shared, stream, &text, lang, voice, more, flush, &others),
            Request::Stop { stream } => stop(&shared, &stream),
            Request::Warm { models } => {
                let (stt, tts): (Vec<String>, Vec<String>) = models.into_iter().partition(|m| {
                    shared
                        .catalog
                        .models
                        .get(m)
                        .is_some_and(|m| m.task == crate::catalog::Task::Stt)
                });
                if !stt.is_empty() {
                    let _ = stt_tx.send(Request::Warm { models: stt });
                }
                if !tts.is_empty() {
                    let mut speech = shared.speech.lock().unwrap();
                    let warm = speech.streams.entry(WARM.into()).or_default();
                    for m in tts {
                        warm.queue.push_back(Sentence {
                            text: String::new(),
                            lang: String::new(),
                            voice: format!("{m}:"),
                        });
                    }
                    speech.schedule(WARM.into());
                    shared.wake.notify_one();
                }
            }
            r @ Request::Transcribe { .. } => {
                let _ = stt_tx.send(r);
            }
        }
    }
    // webacp closed our input: it is gone or done with us.
    std::process::exit(0);
}

/// A stream name nobody else uses: loading models ahead of use.
const WARM: &str = "\u{0}warm";

// The fields of `Request::Say`, as they come.
#[allow(clippy::too_many_arguments)]
fn say(
    shared: &Shared,
    stream: String,
    text: &str,
    lang: String,
    voice: String,
    more: bool,
    flush: bool,
    others: &std::collections::BTreeMap<String, String>,
) {
    let model = voice
        .split_once(':')
        .and_then(|(m, _)| shared.catalog.models.get(m));
    let Some(model) = model else {
        emit(&Event::Error {
            stream: Some(stream.clone()),
            id: None,
            message: format!("no voice {voice:?}"),
        });
        emit(&Event::Done {
            stream,
            stopped: true,
        });
        return;
    };
    const MAX_STREAMS: usize = 32;
    const MAX_QUEUED_SENTENCES: usize = 512;
    let mut speech = shared.speech.lock().unwrap();
    if !speech.streams.contains_key(&stream) && speech.streams.len() >= MAX_STREAMS {
        drop(speech);
        emit(&Event::Error {
            id: None,
            stream: Some(stream),
            message: "too many concurrent speech streams".into(),
        });
        return;
    }
    let s = speech.streams.entry(stream.clone()).or_default();
    if s.seq == 0 && s.batches == 0 && s.queue.is_empty() {
        s.splitter.set_comma_start(model.engine == "supertonic");
    }
    let mut pieces = s.splitter.push(text);
    if !more {
        pieces.extend(s.splitter.finish());
        s.finished = true;
    } else if flush {
        // What waits to be joined with a sentence still to come: said now, the stream stays open.
        pieces.extend(s.splitter.finish());
    }
    let model_for_voice = |v: &str| {
        v.split_once(':')
            .and_then(|(m, _)| shared.catalog.models.get(m))
    };
    for piece in pieces {
        if s.queue.len() >= MAX_QUEUED_SENTENCES {
            break;
        }
        let active_voice = s.sticky_voice.as_deref().unwrap_or(&voice);
        let active_model = model_for_voice(active_voice).unwrap_or(model);
        let detected = text::script_lang(&piece, &lang);
        let active_supports = |l: &str| active_model.langs.iter().any(|m| m == l);
        let alt_voice = detected.filter(|l| !active_supports(l)).and_then(|l| {
            let alt = if l == "zh" { "yue" } else { l };
            others
                .get_key_value(l)
                .or_else(|| others.get_key_value(alt))
        });
        if let Some((l, fallback_voice)) = alt_voice {
            if let Some(fb_model) = model_for_voice(fallback_voice)
                && (fb_model.langs.iter().any(|m| m == &lang)
                    || fb_model.langs.iter().any(|m| m == "en"))
            {
                s.sticky_voice = Some(fallback_voice.clone());
                for queued in &mut s.queue {
                    if fb_model.langs.iter().any(|m| m == &queued.lang) {
                        queued.voice = fallback_voice.clone();
                    }
                }
            }
            s.queue.push_back(Sentence {
                text: piece,
                lang: l.clone(),
                voice: fallback_voice.clone(),
            });
            continue;
        }
        let sentence_lang = text::sentence_lang(&piece, &lang, &active_model.langs);
        s.queue.push_back(Sentence {
            text: piece,
            lang: sentence_lang,
            voice: active_voice.to_string(),
        });
    }
    let idle = s.queue.is_empty() && !s.busy;
    if s.finished && idle {
        speech.remove(&stream);
        drop(speech);
        emit(&Event::Done {
            stream,
            stopped: false,
        });
        return;
    }
    speech.schedule(stream);
    shared.wake.notify_one();
}

fn stop(shared: &Shared, which: &str) {
    let mut speech = shared.speech.lock().unwrap();
    let names: Vec<String> = if let Some(prefix) = which.strip_suffix('*') {
        // "*": all; "<prefix>*": those whose names start with it.
        speech
            .streams
            .keys()
            .filter(|k| k.as_str() != WARM && k.starts_with(prefix))
            .cloned()
            .collect()
    } else if speech.streams.contains_key(which) {
        vec![which.to_string()]
    } else {
        Vec::new()
    };
    for name in &names {
        speech.remove(name);
    }
    drop(speech);
    for name in names {
        emit(&Event::Done {
            stream: name,
            stopped: true,
        });
    }
}

fn synthesis(shared: Arc<Shared>) {
    let mut voices: HashMap<String, Box<dyn Synthesizer>> = HashMap::new();
    loop {
        // The next batch, coalescing adjacent compatible sentences in the queue.
        let (name, sentence, take, ref_rms) = {
            let mut speech = shared.speech.lock().unwrap();
            loop {
                let found = speech
                    .order
                    .iter()
                    .position(|n| speech.streams.get(n).is_some_and(|s| !s.queue.is_empty()));
                if let Some(i) = found {
                    let name = speech.order[i].clone();
                    let s = speech.streams.get_mut(&name).unwrap();
                    let mut batch = s.queue.pop_front().unwrap();
                    // The first batch is the first piece alone: the first sound must not wait for the
                    // rest (an engine that is not streamed makes the whole batch before any of it plays).
                    while let Some(next) = s.queue.front().filter(|_| s.batches > 0) {
                        if next.voice != batch.voice
                            || next.lang != batch.lang
                            || batch.text.chars().count() + next.text.chars().count()
                                > MAX_COALESCE_CHARS
                        {
                            break;
                        }
                        let next = s.queue.pop_front().unwrap();
                        batch.text = text::join_pieces(&batch.text, &next.text);
                    }
                    let take = s.batches;
                    s.batches += 1;
                    let ref_rms = s.ref_rms;
                    s.busy = true;
                    // Round-robin: this stream goes to the back.
                    speech.order.remove(i);
                    speech.order.push_back(name.clone());
                    break (name, batch, take, ref_rms);
                }
                speech = shared.wake.wait(speech).unwrap();
            }
        };

        let (model_id, voice_id) = sentence
            .voice
            .split_once(':')
            .unwrap_or((&sentence.voice, ""));
        let model_id = model_id.to_string();
        if !voices.contains_key(&model_id) {
            let opened = match shared.catalog.models.get(&model_id) {
                Some(m) => engine::open_tts(&shared.models.join(&model_id), m),
                None => Err(format!("no model {model_id:?}")),
            };
            match opened {
                Ok(s) => {
                    voices.insert(model_id.clone(), s);
                }
                Err(e) => {
                    finish_sentence(&shared, &name, true, Some(e));
                    continue;
                }
            }
        }
        if name == WARM || sentence.text.is_empty() {
            finish_sentence(&shared, &name, false, None);
            continue;
        }
        let synth = voices.get_mut(&model_id).unwrap();
        synth.set_take(take);
        let mut resampler = Resampler::new(synth.rate(), RATE);
        let mut cond = BatchConditioner::new(take, ref_rms);
        let mut pending: Vec<f32> = Vec::new();
        let mut first = true;
        let mut send = |samples: &[f32], last: bool| -> bool {
            if shared.speech.lock().unwrap().active(&name).is_none() {
                return false;
            }
            cond.push(samples, last, &mut pending);
            if last {
                apply_fade_out(&mut pending);
            }
            let min_emit = if last {
                1
            } else {
                MIN_PIECE + FADE_OUT_SAMPLES
            };
            let mut sent = 0;
            while pending.len().saturating_sub(sent) >= min_emit && (!last || sent < pending.len())
            {
                let avail = if last {
                    pending.len() - sent
                } else {
                    pending.len() - sent - FADE_OUT_SAMPLES
                };
                if avail < MIN_PIECE && !last {
                    break;
                }
                let end = (sent + avail.min(PIECE)).min(pending.len());
                let pcm = audio::pcm16_base64(&pending[sent..end]);
                // Serialize with stop's Done, without holding the speech
                // mutex while writing to the pipe.
                let mut out = std::io::stdout().lock();
                let seq = {
                    let mut speech = shared.speech.lock().unwrap();
                    let Some(s) = speech.active(&name) else {
                        return false;
                    };
                    s.seq += 1;
                    s.seq - 1
                };
                write_event(
                    &mut out,
                    &Event::Audio {
                        stream: name.clone(),
                        seq,
                        rate: RATE,
                        pcm,
                        text: std::mem::take(&mut first).then(|| sentence.text.clone()),
                    },
                );
                sent = end;
            }
            pending.drain(..sent);
            true
        };
        let result = synth.speak(&sentence.text, &sentence.lang, voice_id, &mut |chunk| {
            send(&resampler.process(chunk), false)
        });
        send(&resampler.flush(), true);
        if take == 0
            && let Some(rms) = cond.voiced_rms()
            && let Ok(mut speech) = shared.speech.lock()
            && let Some(s) = speech.active(&name)
        {
            s.ref_rms = Some(rms);
        }
        finish_sentence(&shared, &name, false, result.err());
    }
}

struct BatchConditioner {
    pause_pending: bool,
    ref_rms: Option<f32>,
    probe: Vec<f32>,
    gain: Option<f32>,
    fade_in_pos: usize,
    voiced_sq: f64,
    voiced_n: u64,
}

impl BatchConditioner {
    fn new(take: u64, ref_rms: Option<f32>) -> Self {
        let immediate = take == 0 || ref_rms.is_none();
        Self {
            pause_pending: take > 0,
            ref_rms,
            probe: Vec::new(),
            gain: immediate.then_some(1.0),
            fade_in_pos: 0,
            voiced_sq: 0.0,
            voiced_n: 0,
        }
    }

    fn push(&mut self, samples: &[f32], last: bool, out: &mut Vec<f32>) {
        if self.gain.is_none() {
            self.probe.extend_from_slice(samples);
            if self.probe.len() < GAIN_PROBE_SAMPLES && !last {
                return;
            }
            let est = voiced_rms_of(&self.probe);
            let gain = match (self.ref_rms, est) {
                (Some(target), Some(measured)) => (target / measured).clamp(0.75, 1.35),
                _ => 1.0,
            };
            self.gain = Some(gain);
            let buffered = std::mem::take(&mut self.probe);
            self.emit(&buffered, gain, out);
            return;
        }
        let gain = self.gain.unwrap_or(1.0);
        self.emit(samples, gain, out);
    }

    fn emit(&mut self, samples: &[f32], gain: f32, out: &mut Vec<f32>) {
        if samples.is_empty() {
            return;
        }
        if self.pause_pending {
            self.pause_pending = false;
            out.resize(out.len() + BATCH_PAUSE_SAMPLES, 0.0);
        }
        for &v in samples {
            let mut x = (v * gain).clamp(-0.98, 0.98);
            if self.fade_in_pos < FADE_IN_SAMPLES {
                let phase = (self.fade_in_pos as f32 + 0.5) / FADE_IN_SAMPLES as f32;
                let alpha = 0.5 * (1.0 - (std::f32::consts::PI * phase).cos());
                x *= alpha;
                self.fade_in_pos += 1;
            }
            if x.abs() >= 0.008 {
                self.voiced_sq += f64::from(x) * f64::from(x);
                self.voiced_n += 1;
            }
            out.push(x);
        }
    }

    fn voiced_rms(&self) -> Option<f32> {
        (self.voiced_n >= 160).then(|| (self.voiced_sq / self.voiced_n as f64).sqrt() as f32)
    }
}

fn voiced_rms_of(samples: &[f32]) -> Option<f32> {
    let mut sq = 0.0f64;
    let mut n = 0u64;
    for &v in samples {
        if v.abs() >= 0.008 {
            sq += f64::from(v) * f64::from(v);
            n += 1;
        }
    }
    (n >= 160).then(|| (sq / n as f64).sqrt() as f32)
}

fn apply_fade_out(samples: &mut [f32]) {
    let n = samples.len().min(FADE_OUT_SAMPLES);
    if n == 0 {
        return;
    }
    let start = samples.len() - n;
    for (i, s) in samples[start..].iter_mut().enumerate() {
        let phase = (i as f32 + 0.5) / n as f32;
        let alpha = 0.5 * (1.0 + (std::f32::consts::PI * phase).cos());
        *s *= alpha;
    }
}

/// A sentence of `name` is done: when that was all and no more is coming, the stream is.
fn finish_sentence(shared: &Shared, name: &str, failed: bool, error: Option<String>) {
    let mut out = std::io::stdout().lock();
    let mut speech = shared.speech.lock().unwrap();
    let Some(s) = speech.active(name) else {
        return;
    };
    s.busy = false;
    let done = failed || ((name == WARM || s.finished) && s.queue.is_empty());
    if done {
        speech.remove(name);
    }
    drop(speech);
    if name == WARM {
        return;
    }
    if let Some(message) = error {
        write_event(
            &mut out,
            &Event::Error {
                stream: Some(name.into()),
                id: None,
                message,
            },
        );
    }
    if done {
        write_event(
            &mut out,
            &Event::Done {
                stream: name.to_string(),
                stopped: failed,
            },
        );
    }
}

fn recognition(shared: Arc<Shared>, rx: mpsc::Receiver<Request>) {
    let mut recognizers: HashMap<String, Box<dyn Recognizer>> = HashMap::new();
    let open =
        |id: &str, recognizers: &mut HashMap<String, Box<dyn Recognizer>>| -> Result<(), String> {
            if recognizers.contains_key(id) {
                return Ok(());
            }
            let m = shared
                .catalog
                .models
                .get(id)
                .ok_or_else(|| format!("no model {id:?}"))?;
            recognizers.insert(
                id.to_string(),
                engine::open_stt(&shared.models.join(id), m)?,
            );
            Ok(())
        };
    for request in rx {
        match request {
            Request::Warm { models } => {
                for m in models {
                    let _ = open(&m, &mut recognizers);
                }
            }
            Request::Transcribe {
                id,
                wav,
                model,
                lang,
            } => {
                let result = (|| {
                    open(&model, &mut recognizers)?;
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(wav.trim())
                        .map_err(|_| "the audio is not base64".to_string())?;
                    let pcm = audio::read_wav(&bytes)?;
                    let samples = audio::resample(&pcm.samples, pcm.rate, 16_000);
                    recognizers
                        .get_mut(&model)
                        .unwrap()
                        .transcribe(&samples, lang.as_deref())
                })();
                match result {
                    Ok(t) => emit(&Event::Transcript {
                        id,
                        text: t.text,
                        lang: t.lang,
                        sound: t.sound,
                    }),
                    Err(message) => emit(&Event::Error {
                        stream: None,
                        id: Some(id),
                        message,
                    }),
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_failure_cannot_cancel_a_replacement_stream() {
        let shared = Shared::new(PathBuf::new());
        // The reader has stopped the old stream and queued another with
        // the same name while the single synthesis thread opens a model.
        say(
            &shared,
            "s".into(),
            "Read this next.",
            "en".into(),
            shared.catalog.languages["en"].voice.clone(),
            false,
            false,
            &Default::default(),
        );
        finish_sentence(&shared, "s", true, Some("cancelled".into()));
        let speech = shared.speech.lock().unwrap();
        assert_eq!(speech.streams["s"].queue[0].text, "Read this next.");
        assert_eq!(speech.order.len(), 1);
    }

    #[test]
    fn a_short_last_sentence_is_said_when_the_agent_pauses() {
        let shared = Shared::new(PathBuf::new());
        let voice = shared.catalog.languages["zh"].voice.clone();
        say(
            &shared,
            "q".into(),
            "可以吗？",
            "zh".into(),
            voice.clone(),
            true,
            false,
            &Default::default(),
        );
        assert!(
            shared.speech.lock().unwrap().streams["q"].queue.is_empty(),
            "held to be joined"
        );
        say(
            &shared,
            "q".into(),
            "",
            "zh".into(),
            voice,
            true,
            true,
            &Default::default(),
        );
        let speech = shared.speech.lock().unwrap();
        assert_eq!(speech.streams["q"].queue.len(), 1, "said now");
        assert!(!speech.streams["q"].finished, "more may follow");
    }

    #[test]
    fn mixed_chinese_and_english_sentences_lock_to_bilingual_voice() {
        let shared = Shared::new(PathBuf::new());
        let mut others = std::collections::BTreeMap::new();
        let zh_voice = shared.catalog.languages["zh"].voice.clone();
        let en_voice = shared.catalog.languages["en"].voice.clone();
        others.insert("zh".into(), zh_voice.clone());
        say(
            &shared,
            "s-mix".into(),
            "Here is the plan. 请先查看日志。Now run tests.",
            "en".into(),
            en_voice,
            false,
            false,
            &others,
        );
        let speech = shared.speech.lock().unwrap();
        let queue = &speech.streams["s-mix"].queue;
        assert_eq!(queue.len(), 3);
        assert!(
            queue.iter().all(|item| item.voice == zh_voice),
            "bilingual reply should stay on the bilingual speaker: {queue:?}"
        );
    }

    #[test]
    fn batch_conditioner_inserts_pause_matches_rms_and_fades_edges() {
        let mut cond = BatchConditioner::new(1, Some(0.20));
        let input = vec![0.10f32; GAIN_PROBE_SAMPLES + 400];
        let mut out = Vec::new();
        cond.push(&input, true, &mut out);
        apply_fade_out(&mut out);

        assert!(out.len() > BATCH_PAUSE_SAMPLES + GAIN_PROBE_SAMPLES);
        assert!(out[..BATCH_PAUSE_SAMPLES].iter().all(|&v| v == 0.0));
        // Fade-in starts near zero and ramps smoothly.
        assert!(out[BATCH_PAUSE_SAMPLES].abs() < 0.01);
        // Clamped gain is 1.35 (0.20 / 0.10 = 2.0 clamped to 1.35 -> 0.135 mid-signal).
        let mid = out[BATCH_PAUSE_SAMPLES + FADE_IN_SAMPLES + 100];
        assert!((mid - 0.135).abs() < 0.005, "mid={mid}");
        // Tail fade-out tapers back near zero.
        assert!(out.last().unwrap().abs() < 0.01);
    }
}
