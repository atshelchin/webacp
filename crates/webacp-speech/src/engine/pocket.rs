//! Pocket TTS (Kyutai): a small causal transformer (the flow LM) makes one
//! 32-number latent frame at a time, a flow head turns noise into each
//! frame, and Mimi's streaming decoder turns frames into 24 kHz audio.
//! Ported from KevinAHM's ONNX reference (`pocket_tts_onnx.py`, Apache-2.0).
//!
//! The model folder holds one language bundle (`bundle.json`, the ONNX
//! graphs, `tokenizer.model`) and the preset voices in
//! `voices/<voice>.safetensors`. A preset voice is the flow LM's state after
//! it heard that voice; `speak` starts each sentence from a copy of it.
//! A voice only works with the weights it was made with: take the voices
//! from a commit of Kyutai's repository whose `model.safetensors` is the
//! one the bundle was exported from.
//!
//! `speak` streams: the first chunk after two frames (0.16 s of speech), then
//! 3–15 frames at a time, depending on how far ahead of playback it is.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use ort::session::{Session, SessionInputValue};
use ort::value::{DynValue, Tensor};
use sentencepiece_rust::SentencePieceProcessor;
use serde::Deserialize;

use super::{Result, Rng, SEED, Synthesizer, err, session};
use crate::catalog::Model;

/// Speech before the decoder's first chunk, in frames.
const FIRST_FRAMES: usize = 2;
/// Fewest and most frames per later chunk.
const MIN_FRAMES: usize = 3;
const MAX_FRAMES: usize = 15;
/// Decode small chunks while less than this much audio is ahead of playback.
const AHEAD_SECS: f32 = 0.2;
/// The end of speech: the flow LM's EOS logit above this.
const EOS_LOGIT: f32 = -4.0;
/// For the frame limit: tokens spoken per second, and slack.
const TOKENS_PER_SEC: f32 = 3.0;
const SLACK_SECS: f32 = 2.0;

#[derive(Deserialize)]
struct Bundle {
    sample_rate: u32,
    frame_rate: f32,
    samples_per_frame: usize,
    latent_dim: usize,
    conditioning_dim: usize,
    #[serde(default)]
    pad_with_spaces_for_short_inputs: bool,
    #[serde(default)]
    remove_semicolons: bool,
    #[serde(default)]
    model_recommended_frames_after_eos: Option<usize>,
    #[serde(default = "fifty")]
    max_token_per_chunk: usize,
    tokenizer_file: String,
    flow_lm_state_manifest: Vec<Entry>,
    mimi_state_manifest: Vec<Entry>,
}

fn fifty() -> usize {
    50
}

/// One state tensor of a graph: fed as `input_name`, comes back as
/// `output_name`; `module`/`key` name it in a voice file.
#[derive(Deserialize)]
struct Entry {
    input_name: String,
    output_name: String,
    module: String,
    key: String,
    dtype: String,
    fill: String,
    shape: Vec<usize>,
}

/// A tensor kept in memory, to make ONNX values from.
#[derive(Clone)]
enum Host {
    F32(Vec<usize>, Vec<f32>),
    I64(Vec<usize>, Vec<i64>),
    Bool(Vec<usize>, Vec<bool>),
}

impl Host {
    /// A tensor of `entry`'s shape and type, filled as it says.
    fn filled(entry: &Entry) -> Result<Host> {
        let shape = entry.shape.clone();
        let n = shape.iter().product();
        let one = entry.fill == "ones";
        Ok(match entry.dtype.as_str() {
            "float32" => {
                let v = match entry.fill.as_str() {
                    "nan" => f32::NAN,
                    "ones" => 1.0,
                    _ => 0.0,
                };
                Host::F32(shape, vec![v; n])
            }
            "int64" => Host::I64(shape, vec![one as i64; n]),
            "bool" => Host::Bool(shape, vec![one; n]),
            other => return Err(format!("state type {other} is not supported")),
        })
    }

    fn value(&self) -> Result<DynValue> {
        Ok(match self {
            Host::F32(s, v) => Tensor::from_array((s.clone(), v.clone()))
                .map_err(err)?
                .into_dyn(),
            Host::I64(s, v) => Tensor::from_array((s.clone(), v.clone()))
                .map_err(err)?
                .into_dyn(),
            Host::Bool(s, v) => Tensor::from_array((s.clone(), v.clone()))
                .map_err(err)?
                .into_dyn(),
        })
    }
}

pub struct Pocket {
    bundle: Bundle,
    tokenizer: SentencePieceProcessor,
    /// Tokens that end a sentence, and those that end a clause.
    stops: HashSet<i32>,
    pauses: HashSet<i32>,
    text: Session,
    main: Session,
    flow: Session,
    mimi: Session,
    dir: PathBuf,
    /// Each voice's flow LM state, made on first use.
    voices: HashMap<String, Arc<Vec<Host>>>,
    temperature: f32,
    lsd_steps: usize,
    rng: Rng,
    seed_offset: u64,
}

/// The int8 graph when the bundle has one, as the reference does.
fn graph(dir: &Path, stem: &str) -> PathBuf {
    let int8 = dir.join(format!("{stem}_int8.onnx"));
    if int8.exists() {
        int8
    } else {
        dir.join(format!("{stem}.onnx"))
    }
}

impl Pocket {
    pub fn open(dir: &Path, model: &Model) -> Result<Pocket> {
        let bytes =
            std::fs::read(dir.join("bundle.json")).map_err(|e| format!("bundle.json: {e}"))?;
        let bundle: Bundle = serde_json::from_slice(&bytes).map_err(err)?;
        let tokenizer = SentencePieceProcessor::open(dir.join(&bundle.tokenizer_file))
            .map_err(|e| format!("{}: {e}", bundle.tokenizer_file))?;
        let tail = |s: &str| -> Result<HashSet<i32>> {
            Ok(tokenizer
                .encode(s)
                .map_err(err)?
                .into_iter()
                .skip(1)
                .collect())
        };
        let (stops, pauses) = (tail(".!...?")?, tail(",;:")?);
        let opt = |k: &str, d: f64| model.options.get(k).and_then(|v| v.as_f64()).unwrap_or(d);
        Ok(Pocket {
            text: session(&dir.join("text_conditioner.onnx"))?,
            main: session(&graph(dir, "flow_lm_main"))?,
            flow: session(&graph(dir, "flow_lm_flow"))?,
            mimi: session(&graph(dir, "mimi_decoder"))?,
            bundle,
            tokenizer,
            stops,
            pauses,
            dir: dir.to_path_buf(),
            voices: HashMap::new(),
            temperature: opt("temperature", 0.7) as f32,
            lsd_steps: (opt("lsd_steps", 1.0) as usize).max(1),
            rng: Rng::new(SEED),
            seed_offset: 0,
        })
    }

    /// The flow LM's state after `voice`.
    fn voice_state(&mut self, voice: &str) -> Result<Arc<Vec<Host>>> {
        if !self.voices.contains_key(voice) {
            let ok = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
            if voice.is_empty() || !voice.chars().all(ok) {
                return Err(format!("no voice {voice:?}"));
            }
            let path = self.dir.join("voices").join(format!("{voice}.safetensors"));
            let bytes = std::fs::read(&path).map_err(|_| format!("no voice {voice:?}"))?;
            let tensors = safetensors(&bytes).map_err(|e| format!("voice {voice}: {e}"))?;
            let state = self
                .bundle
                .flow_lm_state_manifest
                .iter()
                .map(|e| voice_tensor(&tensors, e))
                .collect::<Result<Vec<_>>>()?;
            self.voices.insert(voice.to_string(), Arc::new(state));
        }
        Ok(self.voices[voice].clone())
    }

    fn encode(&self, text: &str) -> Result<Vec<i32>> {
        self.tokenizer.encode(text).map_err(err)
    }

    /// Text as the model wants it, and the frames to let run after EOS.
    fn prepare(&self, text: &str) -> (String, usize) {
        let (t, guess) = prepare(
            text,
            self.bundle.remove_semicolons,
            self.bundle.pad_with_spaces_for_short_inputs,
        );
        let after = self
            .bundle
            .model_recommended_frames_after_eos
            .unwrap_or(guess + 2);
        (t, after)
    }

    /// `_split_into_best_sentences`: pieces of at most `max_token_per_chunk`
    /// tokens, cut at sentence ends, then at commas when still too long.
    fn chunks(&self, text: &str) -> Result<Vec<String>> {
        let max = self.bundle.max_token_per_chunk;
        let (prepared, _) = self.prepare(text);
        let tokens = self.encode(prepared.trim())?;
        let mut segments = Vec::new();
        for (count, segment) in self.segments(&tokens, &self.stops)? {
            if count > max {
                let sub = self.encode(segment.trim())?;
                let parts = self.segments(&sub, &self.pauses)?;
                if parts.len() > 1 {
                    segments.extend(parts);
                    continue;
                }
            }
            segments.push((count, segment));
        }
        let mut out = Vec::new();
        let (mut current, mut n) = (String::new(), 0);
        for (count, segment) in segments {
            if current.is_empty() {
                (current, n) = (segment, count);
            } else if n + count > max {
                out.push(current.trim().to_string());
                (current, n) = (segment, count);
            } else {
                current = format!("{current} {segment}");
                n += count;
            }
        }
        if !current.is_empty() {
            out.push(current.trim().to_string());
        }
        Ok(out)
    }

    /// Token runs that end after a run of `ends` tokens: (length, text).
    fn segments(&self, tokens: &[i32], ends: &HashSet<i32>) -> Result<Vec<(usize, String)>> {
        let mut cuts = vec![0];
        let mut after_end = false;
        for (i, t) in tokens.iter().enumerate() {
            if ends.contains(t) {
                after_end = true;
            } else {
                if after_end {
                    cuts.push(i);
                }
                after_end = false;
            }
        }
        cuts.push(tokens.len());
        cuts.windows(2)
            .map(|w| {
                Ok((
                    w[1] - w[0],
                    self.tokenizer.decode(&tokens[w[0]..w[1]]).map_err(err)?,
                ))
            })
            .collect()
    }

    /// One flow LM step: the conditioning for the next frame and the EOS
    /// logit. `state` is taken and given back updated.
    fn step(
        &mut self,
        sequence: DynValue,
        text: DynValue,
        state: &mut Vec<DynValue>,
    ) -> Result<(Vec<i64>, Vec<f32>, f32)> {
        let manifest = &self.bundle.flow_lm_state_manifest;
        let mut inputs: Vec<(Cow<str>, SessionInputValue)> = Vec::with_capacity(2 + manifest.len());
        inputs.push(("sequence".into(), sequence.into()));
        inputs.push(("text_embeddings".into(), text.into()));
        for (e, v) in manifest.iter().zip(state.drain(..)) {
            inputs.push((e.input_name.as_str().into(), v.into()));
        }
        let mut o = self.main.run(inputs).map_err(err)?;
        let (shape, c) = o[0].try_extract_tensor::<f32>().map_err(err)?;
        let (shape, c) = (shape.to_vec(), c.to_vec());
        let eos = o[1]
            .try_extract_tensor::<f32>()
            .map_err(err)?
            .1
            .first()
            .copied()
            .unwrap_or(f32::NEG_INFINITY);
        for e in manifest {
            state.push(
                o.remove(&e.output_name)
                    .ok_or_else(|| format!("flow LM gave no {}", e.output_name))?,
            );
        }
        Ok((shape, c, eos))
    }

    /// The next latent frame from the flow head: noise moved along the flow
    /// in `lsd_steps` Euler steps.
    fn sample(&mut self, cond: (Vec<i64>, Vec<f32>)) -> Result<Vec<f32>> {
        let dim = self.bundle.latent_dim;
        let std = self.temperature.max(0.0).sqrt();
        let mut x: Vec<f32> = (0..dim).map(|_| self.rng.normal() * std).collect();
        let c = Tensor::from_array(cond).map_err(err)?;
        let dt = 1.0 / self.lsd_steps as f32;
        for j in 0..self.lsd_steps {
            let s = j as f32 * dt;
            let o = self
                .flow
                .run(ort::inputs! {
                    "c" => c.view(),
                    "s" => Tensor::from_array(([1usize, 1], vec![s])).map_err(err)?,
                    "t" => Tensor::from_array(([1usize, 1], vec![s + dt])).map_err(err)?,
                    "x" => Tensor::from_array(([1usize, dim], x.clone())).map_err(err)?,
                })
                .map_err(err)?;
            let flow = o[0].try_extract_tensor::<f32>().map_err(err)?.1;
            for (x, f) in x.iter_mut().zip(flow) {
                *x += f * dt;
            }
        }
        Ok(x)
    }

    /// Mimi: latent frames → audio, carrying the decoder's state.
    fn decode(&mut self, frames: &[f32], state: &mut Vec<DynValue>) -> Result<Vec<f32>> {
        let dim = self.bundle.latent_dim;
        let manifest = &self.bundle.mimi_state_manifest;
        let latent = Tensor::from_array(([1usize, frames.len() / dim, dim], frames.to_vec()))
            .map_err(err)?;
        let mut inputs: Vec<(Cow<str>, SessionInputValue)> = Vec::with_capacity(1 + manifest.len());
        inputs.push(("latent".into(), latent.into()));
        for (e, v) in manifest.iter().zip(state.drain(..)) {
            inputs.push((e.input_name.as_str().into(), v.into()));
        }
        let mut o = self.mimi.run(inputs).map_err(err)?;
        let audio = o[0].try_extract_tensor::<f32>().map_err(err)?.1.to_vec();
        for e in manifest {
            state.push(
                o.remove(&e.output_name)
                    .ok_or_else(|| format!("Mimi gave no {}", e.output_name))?,
            );
        }
        Ok(audio)
    }

    /// Say one chunk (at most `max_token_per_chunk` tokens). False when
    /// `out` said stop.
    fn chunk(
        &mut self,
        text: &str,
        voice: &[Host],
        out: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<bool> {
        let (prepared, after_eos) = self.prepare(text);
        let ids: Vec<i64> = self.encode(&prepared)?.into_iter().map(i64::from).collect();
        let n = ids.len();
        let (dim, cdim) = (self.bundle.latent_dim, self.bundle.conditioning_dim);
        let embeddings = {
            let o = self
                .text
                .run(ort::inputs! { "token_ids" => Tensor::from_array(([1usize, n], ids)).map_err(err)? })
                .map_err(err)?;
            let (_, data) = o[0].try_extract_tensor::<f32>().map_err(err)?;
            data.to_vec()
        };
        let mut state = voice.iter().map(Host::value).collect::<Result<Vec<_>>>()?;
        let empty = |d: usize| -> Result<DynValue> {
            Ok(Tensor::<f32>::from_array(([1usize, 0, d], Vec::new()))
                .map_err(err)?
                .into_dyn())
        };
        let text = Tensor::from_array(([1usize, embeddings.len() / cdim, cdim], embeddings))
            .map_err(err)?;
        self.step(empty(dim)?, text.into_dyn(), &mut state)?;

        let mut mimi = self
            .bundle
            .mimi_state_manifest
            .iter()
            .map(|e| Host::filled(e)?.value())
            .collect::<Result<Vec<_>>>()?;
        let limit =
            ((n as f32 / TOKENS_PER_SEC + SLACK_SECS) * self.bundle.frame_rate).ceil() as usize;
        let frame_secs = self.bundle.samples_per_frame as f32 / self.bundle.sample_rate as f32;
        let mut frames: Vec<f32> = Vec::new();
        let mut decoded = 0;
        let mut started: Option<Instant> = None;
        let mut current = vec![f32::NAN; dim];
        let mut eos_at = None;
        for step in 0..limit {
            let sequence = Tensor::from_array(([1usize, 1, dim], current)).map_err(err)?;
            let (shape, cond, eos) = self.step(sequence.into_dyn(), empty(cdim)?, &mut state)?;
            if eos > EOS_LOGIT && eos_at.is_none() {
                eos_at = Some(step);
            }
            if eos_at.is_some_and(|at| step >= at + after_eos) {
                break;
            }
            current = self.sample((shape, cond))?;
            frames.extend_from_slice(&current);

            let pending = frames.len() / dim - decoded;
            let take = match started {
                None if pending >= FIRST_FRAMES => FIRST_FRAMES,
                None => 0,
                Some(t) => {
                    let ahead = decoded as f32 * frame_secs - t.elapsed().as_secs_f32();
                    if pending >= MAX_FRAMES || (ahead < AHEAD_SECS && pending >= MIN_FRAMES) {
                        pending.min(MAX_FRAMES)
                    } else {
                        0
                    }
                }
            };
            if take > 0 {
                let audio =
                    self.decode(&frames[decoded * dim..(decoded + take) * dim], &mut mimi)?;
                decoded += take;
                started.get_or_insert_with(Instant::now);
                if !out(&audio) {
                    return Ok(false);
                }
            }
        }
        if decoded * dim < frames.len() {
            let audio = self.decode(&frames[decoded * dim..], &mut mimi)?;
            if !out(&audio) {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

impl Synthesizer for Pocket {
    fn rate(&self) -> u32 {
        self.bundle.sample_rate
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
        if text.trim().is_empty() {
            return Ok(());
        }
        // Batch 0 uses SEED; consecutive batches vary prosody deterministically.
        self.rng = Rng::new(SEED ^ self.seed_offset.wrapping_mul(SEED));
        let state = self.voice_state(voice)?;
        for chunk in self.chunks(text)? {
            if chunk.trim().is_empty() {
                continue;
            }
            if !self.chunk(&chunk, &state, out)? {
                break;
            }
        }
        Ok(())
    }
}

/// `_prepare_text_prompt`: one line, a capital first letter, a final stop,
/// and (when the bundle asks) spaces before short texts. Also how many
/// frames to let run after EOS (more for very short texts).
fn prepare(text: &str, remove_semicolons: bool, pad_short: bool) -> (String, usize) {
    let mut t = text.trim().replace(['\n', '\r'], " ").replace("  ", " ");
    if remove_semicolons {
        t = t.replace(';', ",");
    }
    let guess = if t.split_whitespace().count() <= 4 {
        3
    } else {
        1
    };
    let mut chars = t.chars();
    if let Some(first) = chars.next()
        && !first.is_uppercase()
    {
        t = first.to_uppercase().chain(chars).collect();
    }
    if t.chars().last().is_some_and(char::is_alphanumeric) {
        t.push('.');
    }
    if pad_short && t.split_whitespace().count() < 5 {
        t = format!("        {t}");
    }
    (t, guess)
}

/// A voice file's tensor for a state entry (`_state_from_model_state`):
/// the file's tensor, reshaped or copied into a filled one of the entry's
/// shape when it differs; a missing `step` comes from the module's other
/// tensors.
fn voice_tensor(tensors: &HashMap<String, Host>, e: &Entry) -> Result<Host> {
    let target = Host::filled(e)?;
    let get = |key: &str| tensors.get(&format!("{}/{key}", e.module));
    let source = match get(&e.key) {
        Some(t) => t.clone(),
        None if e.key == "step" => {
            let step = if let Some(s) = get("offset").filter(|_| get("end_offset").is_none()) {
                to_f64(s).first().copied().unwrap_or(0.0) as i64
            } else if let Some(c) = get("current_end") {
                shape(c).first().copied().unwrap_or(0) as i64
            } else {
                0
            };
            Host::I64(vec![1], vec![step])
        }
        None => return Ok(target),
    };
    Ok(adapt(&source, target))
}

fn shape(h: &Host) -> &[usize] {
    match h {
        Host::F32(s, _) | Host::I64(s, _) | Host::Bool(s, _) => s,
    }
}

fn to_f64(h: &Host) -> Vec<f64> {
    match h {
        Host::F32(_, v) => v.iter().map(|&x| x as f64).collect(),
        Host::I64(_, v) => v.iter().map(|&x| x as f64).collect(),
        Host::Bool(_, v) => v.iter().map(|&x| x as u8 as f64).collect(),
    }
}

/// `_adapt_state_tensor`: `source` in `target`'s type and shape.
fn adapt(source: &Host, mut target: Host) -> Host {
    let from = shape(source).to_vec();
    match (&mut target, source) {
        (Host::F32(to, v), Host::F32(_, s)) => place(s, &from, v, to),
        (Host::I64(to, v), Host::I64(_, s)) => place(s, &from, v, to),
        (Host::Bool(to, v), Host::Bool(_, s)) => place(s, &from, v, to),
        (Host::F32(to, v), s) => {
            let s: Vec<f32> = to_f64(s).into_iter().map(|x| x as f32).collect();
            place(&s, &from, v, to)
        }
        (Host::I64(to, v), s) => {
            let s: Vec<i64> = to_f64(s).into_iter().map(|x| x as i64).collect();
            place(&s, &from, v, to)
        }
        (Host::Bool(to, v), s) => {
            let s: Vec<bool> = to_f64(s).into_iter().map(|x| x != 0.0).collect();
            place(&s, &from, v, to)
        }
    }
    target
}

/// `src` (shape `from`) into `dst` (shape `to`): all of it when the sizes
/// match; the overlapping corner when only the ranks do; else nothing.
fn place<T: Copy>(src: &[T], from: &[usize], dst: &mut [T], to: &[usize]) {
    if src.len() == dst.len() {
        dst.copy_from_slice(src);
        return;
    }
    let overlap: Vec<usize> = from.iter().zip(to).map(|(&a, &b)| a.min(b)).collect();
    if from.len() != to.len() || overlap.contains(&0) {
        return;
    }
    let strides = |s: &[usize]| {
        let mut st = vec![1; s.len()];
        for i in (0..s.len() - 1).rev() {
            st[i] = st[i + 1] * s[i + 1];
        }
        st
    };
    let (sf, st) = (strides(from), strides(to));
    let last = overlap.len() - 1;
    // Row by row along the last axis.
    let mut index = vec![0; last];
    loop {
        let a: usize = index.iter().zip(&sf).map(|(i, s)| i * s).sum();
        let b: usize = index.iter().zip(&st).map(|(i, s)| i * s).sum();
        dst[b..b + overlap[last]].copy_from_slice(&src[a..a + overlap[last]]);
        let mut d = last;
        loop {
            if d == 0 {
                return;
            }
            d -= 1;
            index[d] += 1;
            if index[d] < overlap[d] {
                break;
            }
            index[d] = 0;
        }
    }
}

/// The tensors of a safetensors file: an 8-byte little-endian header size,
/// a JSON header (name → dtype, shape, byte range), then the data.
fn safetensors(bytes: &[u8]) -> Result<HashMap<String, Host>> {
    #[derive(Deserialize)]
    struct Info {
        dtype: String,
        shape: Vec<usize>,
        data_offsets: (usize, usize),
    }
    let size = bytes
        .get(..8)
        .map(|b| u64::from_le_bytes(b.try_into().unwrap()) as usize)
        .ok_or("not a safetensors file")?;
    let header = bytes.get(8..8 + size).ok_or("not a safetensors file")?;
    let data = &bytes[8 + size..];
    let header: HashMap<String, serde_json::Value> = serde_json::from_slice(header).map_err(err)?;
    let mut out = HashMap::new();
    for (name, v) in header {
        if name == "__metadata__" {
            continue;
        }
        let info: Info = serde_json::from_value(v).map_err(err)?;
        let raw = data
            .get(info.data_offsets.0..info.data_offsets.1)
            .ok_or_else(|| format!("{name}: out of range"))?;
        let n: usize = info.shape.iter().product();
        let shape = info.shape;
        let words = |w: usize| -> Result<std::slice::ChunksExact<'_, u8>> {
            if raw.len() != n * w {
                return Err(format!("{name}: size"));
            }
            Ok(raw.chunks_exact(w))
        };
        let host = match info.dtype.as_str() {
            "F32" => Host::F32(
                shape,
                words(4)?
                    .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
                    .collect(),
            ),
            "F16" => Host::F32(
                shape,
                words(2)?
                    .map(|b| f16(u16::from_le_bytes([b[0], b[1]])))
                    .collect(),
            ),
            "BF16" => Host::F32(
                shape,
                words(2)?
                    .map(|b| f32::from_bits((u16::from_le_bytes([b[0], b[1]]) as u32) << 16))
                    .collect(),
            ),
            "I64" => Host::I64(
                shape,
                words(8)?
                    .map(|b| i64::from_le_bytes(b.try_into().unwrap()))
                    .collect(),
            ),
            "I32" => Host::I64(
                shape,
                words(4)?
                    .map(|b| i32::from_le_bytes(b.try_into().unwrap()) as i64)
                    .collect(),
            ),
            "BOOL" => Host::Bool(shape, words(1)?.map(|b| b[0] != 0).collect()),
            other => return Err(format!("{name}: type {other} is not supported")),
        };
        out.insert(name, host);
    }
    Ok(out)
}

/// IEEE half → single.
fn f16(h: u16) -> f32 {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = ((h >> 10) & 0x1f) as i32;
    let frac = (h & 0x3ff) as f32;
    sign * match exp {
        0 => frac * 2f32.powi(-24),
        31 if frac == 0.0 => f32::INFINITY,
        31 => f32::NAN,
        e => (1.0 + frac / 1024.0) * 2f32.powi(e - 15),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_prepared_as_the_reference_does() {
        assert_eq!(
            prepare("  hello world  ", false, false),
            ("Hello world.".into(), 3)
        );
        assert_eq!(
            prepare("a b c d e!", false, false),
            ("A b c d e!".into(), 1)
        );
        assert_eq!(prepare("x;\ny", true, true), ("        X, y.".into(), 3));
        assert_eq!(prepare("été", false, false).0, "Été.");
    }

    #[test]
    fn states_are_adapted_as_the_reference_does() {
        let e = |shape: Vec<usize>, fill: &str| Entry {
            input_name: String::new(),
            output_name: String::new(),
            module: "m".into(),
            key: "cache".into(),
            dtype: "float32".into(),
            fill: fill.into(),
            shape,
        };
        // A shorter cache goes into the start of a NaN-filled one.
        let src = Host::F32(vec![2, 2], vec![1.0, 2.0, 3.0, 4.0]);
        let Host::F32(s, v) = adapt(&src, Host::filled(&e(vec![2, 3], "nan")).unwrap()) else {
            panic!()
        };
        assert_eq!(s, vec![2, 3]);
        assert_eq!(&v[..2], &[1.0, 2.0]);
        assert!(v[2].is_nan());
        assert_eq!(&v[3..5], &[3.0, 4.0]);
        // Same size: reshaped.
        let Host::F32(s, v) = adapt(&src, Host::filled(&e(vec![4], "zeros")).unwrap()) else {
            panic!()
        };
        assert_eq!((s, v), (vec![4], vec![1.0, 2.0, 3.0, 4.0]));
        // Nothing overlaps: the filled one.
        let Host::F32(_, v) = adapt(&src, Host::filled(&e(vec![2, 0], "zeros")).unwrap()) else {
            panic!()
        };
        assert!(v.is_empty());
    }

    #[test]
    fn safetensors_are_read() {
        let header = br#"{"m/step":{"dtype":"I64","shape":[1],"data_offsets":[0,8]},"m/x":{"dtype":"F16","shape":[2],"data_offsets":[8,12]}}"#;
        let mut bytes = (header.len() as u64).to_le_bytes().to_vec();
        bytes.extend_from_slice(header);
        bytes.extend_from_slice(&7i64.to_le_bytes());
        bytes.extend_from_slice(&[0x00, 0x3c, 0x00, 0xc0]);
        let t = safetensors(&bytes).unwrap();
        assert!(matches!(&t["m/step"], Host::I64(_, v) if v == &[7]));
        assert!(matches!(&t["m/x"], Host::F32(_, v) if v == &[1.0, -2.0]));
    }
}
