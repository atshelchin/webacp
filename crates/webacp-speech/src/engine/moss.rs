//! MOSS-TTS-Nano (OpenMOSS, Apache-2.0): a 0.1B autoregressive model over
//! the 16 codebooks of the MOSS audio tokenizer (12.5 frames a second,
//! 48 kHz stereo). Ported from OpenMOSS's ONNX runtime (`ort_cpu_runtime.py`,
//! `onnx_tts_runtime.py`) by way of the owner's evaluation lab. Two models
//! use it: `moss` (MOSS-TTS-Nano-100M, Mandarin text through sentencepiece)
//! and `canto` (canto-tts-nano, a Cantonese fine-tune that reads Jyutping;
//! `canto.rs`). Only the text side differs ([`Frontend`]).
//!
//! Each frame: the global transformer (prefill, then one decode step per
//! frame with its key/value cache) gives a hidden state; the "fixed sampled
//! frame" graph draws the frame's 16 codes from it with the runtime's default
//! sampling (baked into that graph; this side gives it uniform random numbers
//! and the codes seen so far, for the repetition penalty) and says whether
//! speech goes on. The codec's decode-step graph turns codes into audio as
//! they come, keeping its own state, so `speak` sends audio from the first
//! frame (80 ms) and in larger steps once it is ahead of playback.
//!
//! The model folder, flat (the `.data` files hold the weights of the graphs
//! named alike and must sit next to them):
//!
//! ```text
//! browser_poc_manifest.json                prompt templates, voices (prompt codes)
//! codec_browser_onnx_meta.json             the codec's streaming state
//! tokenizer.model                          sentencepiece
//! moss_tts_prefill.onnx                    \
//! moss_tts_decode_step.onnx                 } + moss_tts_global_shared.data
//! moss_tts_local_fixed_sampled_frame.onnx  + moss_tts_local_shared.data
//! moss_audio_tokenizer_decode_step.onnx    + moss_audio_tokenizer_decode_shared.data
//! ```
//!
//! canto adds `added_tokens.json` and `g2p/` (`canto.rs`).
//!
//! Options (catalog `options`, all optional): `max_frames` (default the
//! manifest's, 375 = 30 s), `max_text_tokens` (the longest piece of text
//! generated at once, default 75; longer sentences are cut, MOSS only).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use ort::session::{Session, SessionInputValue};
use ort::value::{DynValue, Tensor};
use sentencepiece_rust::SentencePieceProcessor;
use serde::Deserialize;

use super::{Result, Rng, SEED, Synthesizer, err, moss_text, sessions};

/// Sampling now and then misses the end of a piece and the model goes on,
/// in bursts of babble between silences. A piece that has had half again
/// the time its text takes at a slow pace (`due`) ends at its next silence
/// of a second, and has at most twice that time. (Some voices pause for
/// over a second within a sentence: before then, a silence ends nothing.)
struct Ending {
    window: usize,
    needed: usize,
    due: usize,
    at: usize,
    run: usize,
}

impl Ending {
    /// Below this (RMS of a 20 ms window) is silence.
    const LEVEL: f32 = 0.01;

    /// For a piece that should take `frames` frames at most.
    fn new(rate: u32, frames: usize) -> Ending {
        Ending {
            window: (rate / 50) as usize,
            needed: rate as usize,
            due: frames * 3 / 2 * rate as usize * 2 / 25,
            at: 0,
            run: 0,
        }
    }

    /// Trim the next audio block at the first eligible silence. The flag
    /// also tells the generator to stop when it lands on a block boundary.
    fn trim<'a>(&mut self, samples: &'a [f32]) -> (&'a [f32], bool) {
        for (i, w) in samples.chunks(self.window).enumerate() {
            self.at += w.len();
            let rms = (w.iter().map(|x| x * x).sum::<f32>() / w.len() as f32).sqrt();
            self.run = if rms < Self::LEVEL {
                self.run + w.len()
            } else {
                0
            };
            if self.at >= self.due && self.run >= self.needed {
                return (&samples[..i * self.window + w.len()], true);
            }
        }
        (samples, false)
    }
}

/// A little time to start and end a piece, in frames.
const FRAMES_BASE: f32 = 12.0;
use crate::catalog::Model;

/// A model's text side.
pub trait Frontend: Send {
    /// One sentence → the pieces to generate, as token ids, each with the
    /// silence (seconds) to put after it.
    fn chunks(&self, text: &str) -> Result<Vec<(Vec<i32>, f32)>>;

    /// About the most frames (12.5 a second) a token of text takes when
    /// spoken at a slow pace: how long a piece should last, at most.
    fn frames_per_token(&self) -> f32;
}

/// MOSS-TTS-Nano-100M's text side: the runtime's cleanup, pieces of at most
/// `max` tokens, sentencepiece.
pub struct Mandarin {
    sp: SentencePieceProcessor,
    max: usize,
}

impl Mandarin {
    pub fn open(dir: &Path, model: &Model) -> Result<Mandarin> {
        let sp = SentencePieceProcessor::open(dir.join("tokenizer.model"))
            .map_err(|e| format!("tokenizer.model: {e}"))?;
        let max = model
            .options
            .get("max_text_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(75) as usize;
        Ok(Mandarin { sp, max })
    }

    fn count(&self, text: &str) -> usize {
        self.sp.encode(text).map(|ids| ids.len()).unwrap_or(0)
    }
}

impl Frontend for Mandarin {
    fn frames_per_token(&self) -> f32 {
        3.5
    }

    fn chunks(&self, text: &str) -> Result<Vec<(Vec<i32>, f32)>> {
        let text = moss_text::normalize(text);
        let pieces = moss_text::split(&text, self.max, &|s| self.count(s));
        let last = pieces.len().saturating_sub(1);
        pieces
            .iter()
            .enumerate()
            .map(|(i, p)| {
                let pause = if i < last {
                    moss_text::pause_after(p)
                } else {
                    0.0
                };
                Ok((self.sp.encode(p).map_err(err)?, pause))
            })
            .collect()
    }
}

#[derive(Deserialize)]
struct Manifest {
    tts_config: TtsConfig,
    prompt_templates: Templates,
    generation_defaults: Defaults,
}

#[derive(Deserialize)]
struct TtsConfig {
    n_vq: usize,
    audio_pad_token_id: i32,
    audio_start_token_id: i32,
    audio_end_token_id: i32,
    audio_user_slot_token_id: i32,
    audio_assistant_slot_token_id: i32,
}

#[derive(Deserialize)]
struct Templates {
    user_prompt_prefix_token_ids: Vec<i32>,
    user_prompt_after_reference_token_ids: Vec<i32>,
    assistant_prompt_prefix_token_ids: Vec<i32>,
}

#[derive(Deserialize)]
struct Defaults {
    max_new_frames: usize,
}

/// The voices of a manifest: MOSS lists presets, canto has one default.
#[derive(Deserialize)]
struct Voices {
    #[serde(default)]
    builtin_voices: Vec<VoiceCodes>,
    #[serde(default)]
    default_voice: Option<VoiceCodes>,
}

#[derive(Deserialize)]
struct VoiceCodes {
    voice: String,
    prompt_audio_codes: Vec<Vec<i32>>,
}

#[derive(Deserialize)]
struct CodecMeta {
    codec_config: CodecConfig,
    streaming_decode: Streaming,
}

#[derive(Deserialize)]
struct CodecConfig {
    sample_rate: u32,
    channels: usize,
    num_quantizers: usize,
}

#[derive(Deserialize)]
struct Streaming {
    transformer_offsets: Vec<Offset>,
    attention_caches: Vec<AttentionCache>,
}

#[derive(Deserialize)]
struct Offset {
    input_name: String,
    output_name: String,
    shape: Vec<usize>,
}

#[derive(Deserialize)]
struct AttentionCache {
    offset_input_name: String,
    offset_output_name: String,
    cached_keys_input_name: String,
    cached_keys_output_name: String,
    cached_values_input_name: String,
    cached_values_output_name: String,
    cached_positions_input_name: String,
    cached_positions_output_name: String,
    offset_shape: Vec<usize>,
    cache_shape: Vec<usize>,
    positions_shape: Vec<usize>,
}

/// A state tensor of the codec's decode step, and how it starts.
struct State {
    input: String,
    output: String,
    shape: Vec<usize>,
    start: Start,
}

#[derive(Clone, Copy)]
enum Start {
    Zero,
    ZeroF32,
    MinusOne,
}

impl State {
    fn initial(&self) -> Result<DynValue> {
        let n = self.shape.iter().product::<usize>();
        let shape = self.shape.clone();
        Ok(match self.start {
            Start::Zero => Tensor::from_array((shape, vec![0i32; n]))
                .map_err(err)?
                .into_dyn(),
            Start::MinusOne => Tensor::from_array((shape, vec![-1i32; n]))
                .map_err(err)?
                .into_dyn(),
            Start::ZeroF32 => Tensor::from_array((shape, vec![0f32; n]))
                .map_err(err)?
                .into_dyn(),
        })
    }
}

pub struct Moss {
    front: Box<dyn Frontend>,
    prefill: Session,
    step: Session,
    frame: Session,
    codec: Session,
    /// The decode step's cache inputs, each with the output that feeds it.
    cache: Vec<(String, String)>,
    codec_state: Vec<State>,
    config: TtsConfig,
    templates: Templates,
    max_frames: usize,
    codebook: usize,
    rate: u32,
    channels: usize,
    dir: PathBuf,
    /// The voices the catalog offers; others in the manifest are not used.
    offered: Vec<String>,
    /// Per voice, the prompt rows before the text (template and voice codes).
    voices: HashMap<String, Vec<i32>>,
    rng: Rng,
    seed_offset: u64,
}

impl Moss {
    pub fn open(dir: &Path, model: &Model, front: Box<dyn Frontend>) -> Result<Moss> {
        let read = |name: &str| std::fs::read(dir.join(name)).map_err(|e| format!("{name}: {e}"));
        let manifest: Manifest =
            serde_json::from_slice(&read("browser_poc_manifest.json")?).map_err(err)?;
        let codec: CodecMeta =
            serde_json::from_slice(&read("codec_browser_onnx_meta.json")?).map_err(err)?;
        if codec.codec_config.num_quantizers != manifest.tts_config.n_vq {
            return Err("the codec and the model disagree on codebooks".into());
        }
        let mut codec_state = Vec::new();
        for o in codec.streaming_decode.transformer_offsets {
            codec_state.push(State {
                input: o.input_name,
                output: o.output_name,
                shape: o.shape,
                start: Start::Zero,
            });
        }
        for a in codec.streaming_decode.attention_caches {
            for (input, output, shape, start) in [
                (
                    a.offset_input_name,
                    a.offset_output_name,
                    a.offset_shape,
                    Start::Zero,
                ),
                (
                    a.cached_keys_input_name,
                    a.cached_keys_output_name,
                    a.cache_shape.clone(),
                    Start::ZeroF32,
                ),
                (
                    a.cached_values_input_name,
                    a.cached_values_output_name,
                    a.cache_shape,
                    Start::ZeroF32,
                ),
                (
                    a.cached_positions_input_name,
                    a.cached_positions_output_name,
                    a.positions_shape,
                    Start::MinusOne,
                ),
            ] {
                codec_state.push(State {
                    input,
                    output,
                    shape,
                    start,
                });
            }
        }
        let [step, frame, prefill, codec_session] = sessions([
            &dir.join("moss_tts_decode_step.onnx"),
            &dir.join("moss_tts_local_fixed_sampled_frame.onnx"),
            &dir.join("moss_tts_prefill.onnx"),
            &dir.join("moss_audio_tokenizer_decode_step.onnx"),
        ])?;
        let cache = step
            .inputs()
            .iter()
            .filter_map(|i| {
                let name = i.name();
                name.strip_prefix("past_")
                    .filter(|_| name != "past_valid_lengths")
                    .map(|rest| (name.to_string(), format!("present_{rest}")))
            })
            .collect();
        // repetition_seen_mask: [batch, n_vq, codebook].
        let codebook = frame
            .inputs()
            .iter()
            .find(|i| i.name() == "repetition_seen_mask")
            .and_then(|i| i.dtype().tensor_shape().and_then(|s| s.last().copied()))
            .filter(|&n| n > 0)
            .unwrap_or(1024) as usize;
        let max_frames = model
            .options
            .get("max_frames")
            .and_then(|v| v.as_u64())
            .map_or(manifest.generation_defaults.max_new_frames, |n| n as usize);
        Ok(Moss {
            front,
            prefill,
            step,
            frame,
            codec: codec_session,
            cache,
            codec_state,
            config: manifest.tts_config,
            templates: manifest.prompt_templates,
            max_frames,
            codebook,
            rate: codec.codec_config.sample_rate,
            channels: codec.codec_config.channels,
            dir: dir.to_path_buf(),
            offered: model.voices.iter().map(|v| v.id.clone()).collect(),
            voices: HashMap::new(),
            rng: Rng::new(SEED),
            seed_offset: 0,
        })
    }

    /// The rows before the text for `voice`: template, the voice's codes in
    /// user slots, template.
    fn voice(&mut self, voice: &str) -> Result<&[i32]> {
        if !self.voices.contains_key(voice) {
            let valid = !voice.is_empty()
                && voice
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
            if !valid || !self.offered.iter().any(|v| v == voice) {
                return Err(format!("no voice {voice:?}"));
            }
            let bytes = std::fs::read(self.dir.join("browser_poc_manifest.json")).map_err(err)?;
            let all: Voices = serde_json::from_slice(&bytes).map_err(err)?;
            let codes = all
                .builtin_voices
                .into_iter()
                .chain(all.default_voice)
                .find(|v| v.voice == voice)
                .ok_or_else(|| format!("no voice {voice:?}"))?
                .prompt_audio_codes;
            let c = &self.config;
            let mut rows = Vec::new();
            for &id in &self.templates.user_prompt_prefix_token_ids {
                self.text_row(&mut rows, id);
            }
            self.text_row(&mut rows, c.audio_start_token_id);
            for frame in &codes {
                rows.push(c.audio_user_slot_token_id);
                for q in 0..c.n_vq {
                    rows.push(frame.get(q).copied().unwrap_or(c.audio_pad_token_id));
                }
            }
            self.text_row(&mut rows, c.audio_end_token_id);
            for &id in &self.templates.user_prompt_after_reference_token_ids {
                self.text_row(&mut rows, id);
            }
            self.voices.insert(voice.to_string(), rows);
        }
        Ok(&self.voices[voice])
    }

    fn text_row(&self, rows: &mut Vec<i32>, id: i32) {
        rows.push(id);
        rows.extend(std::iter::repeat_n(
            self.config.audio_pad_token_id,
            self.config.n_vq,
        ));
    }

    /// Generates one piece of text; `out` as in [`Synthesizer::speak`].
    /// False: the listener said stop.
    fn generate(
        &mut self,
        rows: Vec<i32>,
        due: usize,
        out: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<bool> {
        let n_vq = self.config.n_vq;
        let width = n_vq + 1;
        let len = rows.len() / width;
        // Time spent per graph, for WEBACP_SPEECH_DEBUG.
        let mut took = [std::time::Duration::ZERO; 4];
        let t = Instant::now();
        let (mut hidden, mut past) = {
            let mut o = self
                .prefill
                .run(vec![
                    (
                        "input_ids",
                        SessionInputValue::from(
                            Tensor::from_array(([1usize, len, width], rows)).map_err(err)?,
                        ),
                    ),
                    (
                        "attention_mask",
                        Tensor::from_array(([1usize, len], vec![1i32; len]))
                            .map_err(err)?
                            .into(),
                    ),
                ])
                .map_err(err)?;
            let hidden = last_row(&o["global_hidden"])?;
            let past = take(&mut o, &self.cache)?;
            (hidden, past)
        };
        took[0] += t.elapsed();
        let mut past_len = len as i32;
        let mut seen = vec![0i32; n_vq * self.codebook];
        let mut codec = self
            .codec_state
            .iter()
            .map(State::initial)
            .collect::<Result<Vec<_>>>()?;
        let mut pending: Vec<i32> = Vec::new();
        let mut ending = Ending::new(self.rate, due);
        let mut sent = 0usize;
        let mut first: Option<Instant> = None;

        let limit = self.max_frames.min(2 * due);
        for _ in 0..limit {
            let u = |rng: &mut Rng| rng.uniform().clamp(0.0, 0.999_999_94) as f32;
            let assistant = u(&mut self.rng);
            let audio: Vec<f32> = (0..n_vq).map(|_| u(&mut self.rng)).collect();
            let t = Instant::now();
            let codes: Vec<i32> = {
                let o = self
                    .frame
                    .run(vec![
                        (
                            "global_hidden",
                            SessionInputValue::from(
                                Tensor::from_array(([1usize, hidden.len()], hidden))
                                    .map_err(err)?,
                            ),
                        ),
                        (
                            "repetition_seen_mask",
                            Tensor::from_array(([1usize, n_vq, self.codebook], seen.clone()))
                                .map_err(err)?
                                .into(),
                        ),
                        (
                            "assistant_random_u",
                            Tensor::from_array(([1usize], vec![assistant]))
                                .map_err(err)?
                                .into(),
                        ),
                        (
                            "audio_random_u",
                            Tensor::from_array(([1usize, n_vq], audio))
                                .map_err(err)?
                                .into(),
                        ),
                    ])
                    .map_err(err)?;
                let go = o["should_continue"]
                    .try_extract_tensor::<i32>()
                    .map_err(err)?
                    .1
                    .first()
                    .copied()
                    .unwrap_or(0);
                if go == 0 {
                    break;
                }
                o["frame_token_ids"]
                    .try_extract_tensor::<i32>()
                    .map_err(err)?
                    .1
                    .to_vec()
            };
            took[1] += t.elapsed();
            if codes.len() != n_vq {
                return Err("the model gave a frame of the wrong size".into());
            }
            for (q, &c) in codes.iter().enumerate() {
                if (0..self.codebook as i32).contains(&c) {
                    seen[q * self.codebook + c as usize] = 1;
                }
            }
            pending.extend_from_slice(&codes);

            // Audio as soon as it is due: a frame at a time at first, then
            // more at once as the audio sent gets ahead of the clock.
            if pending.len() / n_vq >= self.budget(sent, first) {
                let t = Instant::now();
                let samples = self.decode(&mut codec, &pending)?;
                took[3] += t.elapsed();
                pending.clear();
                // Speech that fell silent for long has ended: what the model
                // says after that is babble (sampling missed the end).
                let (samples, ended) = ending.trim(&samples);
                if !samples.is_empty() {
                    first.get_or_insert_with(Instant::now);
                    sent += samples.len();
                    if !out(samples) {
                        return Ok(false);
                    }
                }
                if ended {
                    break;
                }
            }

            let mut next = vec![self.config.audio_pad_token_id; width];
            next[0] = self.config.audio_assistant_slot_token_id;
            next[1..].copy_from_slice(&codes);
            let mut inputs: Vec<(String, SessionInputValue)> = vec![
                (
                    "input_ids".into(),
                    Tensor::from_array(([1usize, 1, width], next))
                        .map_err(err)?
                        .into(),
                ),
                (
                    "past_valid_lengths".into(),
                    Tensor::from_array(([1usize], vec![past_len]))
                        .map_err(err)?
                        .into(),
                ),
            ];
            for ((name, _), value) in self.cache.iter().zip(past) {
                inputs.push((name.clone(), value.into()));
            }
            let t = Instant::now();
            let mut o = self.step.run(inputs).map_err(err)?;
            hidden = last_row(&o["global_hidden"])?;
            past = take(&mut o, &self.cache)?;
            past_len += 1;
            took[2] += t.elapsed();
        }
        if std::env::var_os("WEBACP_SPEECH_DEBUG").is_some() {
            eprintln!(
                "moss: {len} prompt rows, {} frames (at most {limit}); prefill {:.3}s, frames {:.3}s, steps {:.3}s, codec {:.3}s",
                past_len as usize - len,
                took[0].as_secs_f32(),
                took[1].as_secs_f32(),
                took[2].as_secs_f32(),
                took[3].as_secs_f32()
            );
        }
        if !pending.is_empty() {
            let samples = self.decode(&mut codec, &pending)?;
            // The last partial batch can also cross the silence threshold.
            let (samples, _) = ending.trim(&samples);
            if !samples.is_empty() && !out(samples) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Frames to decode at once (`_resolve_stream_decode_frame_budget`):
    /// one until there is audio 0.2 s ahead of the clock, then 2, 4, 8.
    fn budget(&self, sent: usize, first: Option<Instant>) -> usize {
        let Some(first) = first else { return 1 };
        let lead = sent as f32 / self.rate as f32 - first.elapsed().as_secs_f32();
        match lead {
            l if l < 0.20 => 1,
            l if l < 0.55 => 2,
            l if l < 1.10 => 4,
            _ => 8,
        }
    }

    /// Codes (frames × n_vq) → mono samples, through the codec's decode step.
    fn decode(&mut self, state: &mut Vec<DynValue>, codes: &[i32]) -> Result<Vec<f32>> {
        let frames = codes.len() / self.config.n_vq;
        let mut inputs: Vec<(String, SessionInputValue)> = vec![
            (
                "audio_codes".into(),
                Tensor::from_array(([1usize, frames, self.config.n_vq], codes.to_vec()))
                    .map_err(err)?
                    .into(),
            ),
            (
                "audio_code_lengths".into(),
                Tensor::from_array(([1usize], vec![frames as i32]))
                    .map_err(err)?
                    .into(),
            ),
        ];
        for (s, value) in self.codec_state.iter().zip(state.drain(..)) {
            inputs.push((s.input.clone(), value.into()));
        }
        let mut o = self.codec.run(inputs).map_err(err)?;
        for s in &self.codec_state {
            state.push(
                o.remove(&s.output)
                    .ok_or_else(|| format!("the codec gave no {}", s.output))?,
            );
        }
        let length = o["audio_lengths"]
            .try_extract_tensor::<i32>()
            .map_err(err)?
            .1
            .first()
            .copied()
            .unwrap_or(0)
            .max(0) as usize;
        let (shape, audio) = o["audio"].try_extract_tensor::<f32>().map_err(err)?;
        // [1, channels, samples]: the channels averaged.
        let channels =
            (shape.get(1).copied().unwrap_or(1).max(1) as usize).min(self.channels.max(1));
        let stride = shape.get(2).copied().unwrap_or(0) as usize;
        let length = length.min(stride);
        Ok((0..length)
            .map(|i| (0..channels).map(|c| audio[c * stride + i]).sum::<f32>() / channels as f32)
            .collect())
    }
}

/// The last position of `[1, seq, hidden]`.
fn last_row(value: &DynValue) -> Result<Vec<f32>> {
    let (shape, data) = value.try_extract_tensor::<f32>().map_err(err)?;
    let width = shape.last().copied().unwrap_or(0) as usize;
    if width == 0 || data.len() < width {
        return Err("empty hidden state".into());
    }
    Ok(data[data.len() - width..].to_vec())
}

/// The new key/value cache from a run's outputs, in the decode step's order.
fn take(
    outputs: &mut ort::session::SessionOutputs,
    cache: &[(String, String)],
) -> Result<Vec<DynValue>> {
    cache
        .iter()
        .map(|(_, present)| {
            outputs
                .remove(present)
                .ok_or_else(|| format!("no {present}"))
        })
        .collect()
}

impl Synthesizer for Moss {
    fn rate(&self) -> u32 {
        self.rate
    }

    fn set_take(&mut self, take: u64) {
        self.seed_offset = take;
    }

    fn speak(
        &mut self,
        text: &str,
        _lang: &str,
        voice: &str,
        out: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<()> {
        let prompt = self.voice(voice)?.to_vec();
        // Batch 0 uses SEED; consecutive batches vary prosody deterministically.
        self.rng = Rng::new(SEED ^ self.seed_offset.wrapping_mul(SEED));
        for (ids, pause) in self.front.chunks(text)? {
            let mut rows = prompt.clone();
            for &id in &ids {
                self.text_row(&mut rows, id);
            }
            for &id in &self.templates.assistant_prompt_prefix_token_ids {
                self.text_row(&mut rows, id);
            }
            self.text_row(&mut rows, self.config.audio_start_token_id);
            let due = (FRAMES_BASE + self.front.frames_per_token() * ids.len() as f32) as usize;
            if !self.generate(rows, due, out)? {
                return Ok(());
            }
            if pause > 0.0 && !out(&vec![0.0; (pause * self.rate as f32).round() as usize]) {
                return Ok(());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_silence_trims_the_last_batch_but_an_early_pause_does_not() {
        // At 1,000 samples/s, 20 frames allow 2,400 samples before
        // stopping on a full second of silence. No model files needed.
        let mut ending = Ending::new(1_000, 20);
        assert!(!ending.trim(&[0.0; 1_200]).1);
        assert!(!ending.trim(&[0.5; 800]).1);
        assert!(!ending.trim(&[0.0; 700]).1);
        let mut tail = [0.0; 400];
        tail[300..].fill(0.5);
        let (kept, stopped) = ending.trim(&tail);
        assert!(stopped);
        assert_eq!(kept, &tail[..300]);
    }

    /// The model files: `WEBACP_MOSS_MODELS=<dir>`, holding `moss-nano/` and
    /// `canto-nano/` laid out as in the module doc. Run with `--ignored`.
    fn open(engine: &str, id: &str, voices: &[&str]) -> Box<dyn Synthesizer> {
        let dir = std::env::var("WEBACP_MOSS_MODELS").expect("WEBACP_MOSS_MODELS");
        let voices: Vec<_> = voices
            .iter()
            .map(|v| serde_json::json!({ "id": v, "name": v }))
            .collect();
        let model: Model = serde_json::from_value(serde_json::json!({
            "task": "tts", "engine": engine, "name": id, "langs": [], "license": "",
            "rate": 48000, "voices": voices, "files": [],
        }))
        .unwrap();
        super::super::open_tts(&Path::new(&dir).join(id), &model).unwrap()
    }

    #[test]
    #[ignore]
    fn speech_comes_frame_by_frame_and_stops_when_told() {
        for (engine, id, voice, text) in [
            (
                "moss",
                "moss-nano",
                "Junhao",
                "今天天气很好，我们去公园散步吧。",
            ),
            (
                "canto",
                "canto-nano",
                "male_default",
                "多謝晒，今日天氣幾好。",
            ),
        ] {
            let mut s = open(engine, id, &[voice]);
            assert_eq!(s.rate(), 48_000);
            let mut chunks = Vec::new();
            s.speak(text, "", voice, &mut |c| {
                chunks.push(c.len());
                true
            })
            .unwrap();
            // The first frame (80 ms) on its own, then more.
            assert_eq!(chunks[0], 3840, "{id}");
            assert!(chunks.len() > 3, "{id}: {chunks:?}");
            let total: usize = chunks.iter().sum();
            assert!(total > 48_000, "{id}: {total} samples");

            let mut calls = 0;
            s.speak(text, "", voice, &mut |_| {
                calls += 1;
                false
            })
            .unwrap();
            assert_eq!(calls, 1, "{id}: went on after stop");
        }
    }

    #[test]
    #[ignore]
    fn only_the_offered_voices() {
        let mut s = open("moss", "moss-nano", &["Junhao"]);
        for voice in ["Trump", "Zhiming", "../x", ""] {
            assert!(
                s.speak("你好。", "zh", voice, &mut |_| true).is_err(),
                "{voice}"
            );
        }
    }
}
