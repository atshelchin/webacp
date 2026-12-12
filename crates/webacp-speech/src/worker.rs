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
use std::io::{BufRead as _, Write as _};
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
const IDLE: Duration = Duration::from_secs(600);

fn emit(event: &Event) {
    let line = serde_json::to_string(event).expect("events serialize");
    let mut out = std::io::stdout().lock();
    // webacp gone: nothing to do but leave.
    if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
        std::process::exit(0);
    }
}

struct Sentence {
    text: String,
    lang: String,
    voice: String,
}

#[derive(Default)]
struct Stream {
    splitter: Splitter,
    queue: VecDeque<Sentence>,
    /// `more: false` has come.
    finished: bool,
    seq: u64,
    /// Being spoken now (the synthesis thread holds a sentence of it).
    busy: bool,
}

#[derive(Default)]
struct Speech {
    streams: HashMap<String, Stream>,
    /// Streams in the order their text came, for fairness.
    order: VecDeque<String>,
    /// Bumped by `stop`; a piece made under an older value is not sent.
    generation: HashMap<String, u64>,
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
    fn touch(&self) {
        self.last
            .store(self.start.elapsed().as_secs(), Ordering::Relaxed);
    }
}

pub fn run(models: PathBuf) -> Result<(), String> {
    let shared = Arc::new(Shared {
        speech: Mutex::new(Speech::default()),
        wake: Condvar::new(),
        catalog: Catalog::builtin(),
        models,
        last: AtomicU64::new(0),
        start: Instant::now(),
    });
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
                others,
            } => say(&shared, stream, &text, lang, voice, more, &others),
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
                    speech.order.push_back(WARM.into());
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

fn say(
    shared: &Shared,
    stream: String,
    text: &str,
    lang: String,
    voice: String,
    more: bool,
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
    let mut speech = shared.speech.lock().unwrap();
    let s = speech.streams.entry(stream.clone()).or_default();
    let mut pieces = s.splitter.push(text);
    if !more {
        pieces.extend(s.splitter.finish());
        s.finished = true;
    }
    for piece in pieces {
        // A sentence the voice cannot say (a Chinese one for an English voice): another language's voice says it.
        let other = text::script_lang(&piece, &lang)
            .filter(|l| !model.langs.iter().any(|m| m == l))
            .and_then(|l| {
                let alt = if l == "zh" { "yue" } else { l };
                others
                    .get_key_value(l)
                    .or_else(|| others.get_key_value(alt))
            });
        if let Some((l, v)) = other {
            s.queue.push_back(Sentence {
                text: piece,
                lang: l.clone(),
                voice: v.clone(),
            });
            continue;
        }
        let sentence_lang = text::sentence_lang(&piece, &lang, &model.langs);
        s.queue.push_back(Sentence {
            text: piece,
            lang: sentence_lang,
            voice: voice.clone(),
        });
    }
    let idle = s.queue.is_empty() && !s.busy;
    if s.finished && idle {
        speech.streams.remove(&stream);
        drop(speech);
        emit(&Event::Done {
            stream,
            stopped: false,
        });
        return;
    }
    if !speech.order.contains(&stream) {
        speech.order.push_back(stream);
    }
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
        *speech.generation.entry(name.clone()).or_default() += 1;
        speech.streams.remove(name);
        speech.order.retain(|s| s != name);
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
        // The next sentence, from the stream that has waited longest.
        let (name, sentence, generation) = {
            let mut speech = shared.speech.lock().unwrap();
            loop {
                let found = speech
                    .order
                    .iter()
                    .position(|n| speech.streams.get(n).is_some_and(|s| !s.queue.is_empty()));
                if let Some(i) = found {
                    let name = speech.order[i].clone();
                    let generation = speech.generation.get(&name).copied().unwrap_or(0);
                    let s = speech.streams.get_mut(&name).unwrap();
                    let sentence = s.queue.pop_front().unwrap();
                    s.busy = true;
                    // Round-robin: this stream goes to the back.
                    speech.order.remove(i);
                    speech.order.push_back(name.clone());
                    break (name, sentence, generation);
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
                    if name != WARM {
                        emit(&Event::Error {
                            stream: Some(name.clone()),
                            id: None,
                            message: e,
                        });
                    }
                    finish_sentence(&shared, &name, true);
                    continue;
                }
            }
        }
        if name == WARM || sentence.text.is_empty() {
            finish_sentence(&shared, &name, false);
            continue;
        }
        let synth = voices.get_mut(&model_id).unwrap();
        let mut resampler = Resampler::new(synth.rate(), RATE);
        let mut pending: Vec<f32> = Vec::new();
        let mut first = true;
        let live = |shared: &Shared| {
            shared
                .speech
                .lock()
                .unwrap()
                .generation
                .get(&name)
                .copied()
                .unwrap_or(0)
                == generation
        };
        let mut send = |samples: &[f32], last: bool, first: &mut bool| -> bool {
            if !live(&shared) {
                return false;
            }
            pending.extend_from_slice(samples);
            while pending.len() >= MIN_PIECE || (last && !pending.is_empty()) {
                let n = pending.len().min(PIECE);
                let chunk: Vec<f32> = pending.drain(..n).collect();
                let seq = {
                    let mut speech = shared.speech.lock().unwrap();
                    match speech.streams.get_mut(&name) {
                        Some(s) => {
                            s.seq += 1;
                            s.seq - 1
                        }
                        None => return false,
                    }
                };
                emit(&Event::Audio {
                    stream: name.clone(),
                    seq,
                    rate: RATE,
                    pcm: audio::pcm16_base64(&chunk),
                    text: std::mem::take(first).then(|| sentence.text.clone()),
                });
            }
            true
        };
        let result = synth.speak(&sentence.text, &sentence.lang, voice_id, &mut |chunk| {
            let converted = resampler.process(chunk);
            send(&converted, false, &mut first)
        });
        let tail = resampler.flush();
        let ok = send(&tail, true, &mut first);
        if let Err(e) = result {
            emit(&Event::Error {
                stream: Some(name.clone()),
                id: None,
                message: e,
            });
        }
        let _ = ok;
        finish_sentence(&shared, &name, false);
    }
}

/// A sentence of `name` is done: when that was all and no more is coming, the stream is.
fn finish_sentence(shared: &Shared, name: &str, failed: bool) {
    let mut speech = shared.speech.lock().unwrap();
    let Some(s) = speech.streams.get_mut(name) else {
        return;
    };
    s.busy = false;
    if failed {
        s.queue.clear();
        s.finished = true;
    }
    if name == WARM && s.queue.is_empty() {
        speech.streams.remove(name);
        speech.order.retain(|n| n != name);
        return;
    }
    if s.finished && s.queue.is_empty() {
        speech.streams.remove(name);
        speech.order.retain(|n| n != name);
        drop(speech);
        emit(&Event::Done {
            stream: name.to_string(),
            stopped: failed,
        });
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
