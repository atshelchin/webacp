//! SenseVoice Small (Alibaba): non-autoregressive CTC recognizer for
//! Mandarin, Cantonese, Japanese, Korean and English, with punctuation and
//! a language tag. Front end as sherpa-onnx runs this export: 80-bin
//! Kaldi fbank on int16-scaled audio, frames stacked 7 at a time every 6
//! (LFR), then the model's CMVN.

use std::collections::HashMap;
use std::path::Path;

use ort::{inputs, session::Session, value::Tensor};

use super::{Recognizer, Result, Transcript, err, session};
use crate::features::{Fbank, FbankOptions};

pub struct SenseVoice {
    session: Session,
    tokens: Vec<String>,
    fbank: Fbank,
    window: usize,
    shift: usize,
    neg_mean: Vec<f32>,
    inv_stddev: Vec<f32>,
    langs: HashMap<String, i32>,
    with_itn: i32,
}

impl SenseVoice {
    pub fn open(dir: &Path) -> Result<SenseVoice> {
        let session = session(&dir.join("model.int8.onnx"))?;
        let meta = session.metadata().map_err(err)?;
        let get = |k: &str| {
            meta.custom(k)
                .ok_or_else(|| format!("SenseVoice model: no {k}"))
        };
        let floats = |k: &str| -> Result<Vec<f32>> {
            get(k)?
                .split(',')
                .map(|x| x.trim().parse::<f32>().map_err(err))
                .collect()
        };
        let int = |k: &str| -> Result<i32> { get(k)?.trim().parse().map_err(err) };
        let mut langs = HashMap::new();
        for l in ["auto", "zh", "en", "yue", "ja", "ko"] {
            langs.insert(l.to_string(), int(&format!("lang_{l}"))?);
        }
        let (window, shift) = (
            int("lfr_window_size")? as usize,
            int("lfr_window_shift")? as usize,
        );
        let (neg_mean, inv_stddev, with_itn) =
            (floats("neg_mean")?, floats("inv_stddev")?, int("with_itn")?);
        drop(meta);
        let tokens = read_tokens(&dir.join("tokens.txt"))?;
        Ok(SenseVoice {
            session,
            tokens,
            fbank: Fbank::new(16_000, FbankOptions::sensevoice()),
            window,
            shift,
            neg_mean,
            inv_stddev,
            langs,
            with_itn,
        })
    }
}

pub(crate) fn read_tokens(path: &Path) -> Result<Vec<String>> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut tokens = Vec::new();
    for line in text.lines() {
        let Some((tok, id)) = line.rsplit_once(' ') else {
            continue;
        };
        let id: usize = id.trim().parse().map_err(err)?;
        if tokens.len() <= id {
            tokens.resize(id + 1, String::new());
        }
        tokens[id] = tok.to_string();
    }
    Ok(tokens)
}

impl Recognizer for SenseVoice {
    fn transcribe(&mut self, samples: &[f32], lang: Option<&str>) -> Result<Transcript> {
        let scaled: Vec<f32> = samples.iter().map(|s| s * 32768.0).collect();
        let (frames, feats) = self.fbank.compute(&scaled);
        let dim = 80;
        if frames == 0 {
            return Ok(Transcript {
                text: String::new(),
                lang: None,
            });
        }
        // LFR as sherpa-onnx does it: windows centred every `shift` frames,
        // the first frame repeated on the left, the last on the right.
        let out_frames = 1 + (frames - 1) / self.shift;
        let width = dim * self.window;
        let left = (self.window - 1) / 2;
        let mut x = Vec::with_capacity(out_frames * width);
        for i in 0..out_frames {
            let center = i * self.shift;
            for j in 0..self.window {
                let f = (center + j).saturating_sub(left).min(frames - 1);
                x.extend_from_slice(&feats[f * dim..(f + 1) * dim]);
            }
        }
        for row in x.chunks_exact_mut(width) {
            for ((v, m), s) in row.iter_mut().zip(&self.neg_mean).zip(&self.inv_stddev) {
                *v = (*v + m) * s;
            }
        }
        let lang_id = lang
            .and_then(|l| self.langs.get(l))
            .copied()
            .unwrap_or(self.langs["auto"]);
        let outputs = self
            .session
            .run(inputs! {
                "x" => Tensor::from_array(([1usize, out_frames, width], x)).map_err(err)?,
                "x_length" => Tensor::from_array(([1usize], vec![out_frames as i32])).map_err(err)?,
                "language" => Tensor::from_array(([1usize], vec![lang_id])).map_err(err)?,
                "text_norm" => Tensor::from_array(([1usize], vec![self.with_itn])).map_err(err)?,
            })
            .map_err(err)?;
        let (shape, logits) = outputs["logits"].try_extract_tensor::<f32>().map_err(err)?;
        let (t, vocab) = (shape[1] as usize, shape[2] as usize);
        let mut ids = Vec::new();
        let mut prev = usize::MAX;
        for f in 0..t {
            let row = &logits[f * vocab..(f + 1) * vocab];
            let best = row
                .iter()
                .enumerate()
                .fold((0, f32::MIN), |b, (i, &v)| if v > b.1 { (i, v) } else { b })
                .0;
            if best != prev && best != 0 {
                ids.push(best);
            }
            prev = best;
        }
        let mut heard = None;
        let mut text = String::new();
        for id in ids {
            let tok = self.tokens.get(id).map(String::as_str).unwrap_or("");
            if let Some(tag) = tok.strip_prefix("<|").and_then(|t| t.strip_suffix("|>")) {
                if heard.is_none() && matches!(tag, "zh" | "en" | "yue" | "ja" | "ko") {
                    heard = Some(tag.to_string());
                }
                continue;
            }
            text.push_str(&tok.replace('▁', " "));
        }
        Ok(Transcript {
            text: text.trim().to_string(),
            lang: heard,
        })
    }
}
