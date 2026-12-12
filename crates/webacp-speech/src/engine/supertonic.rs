//! Supertonic 3 (Supertone): flow-matching TTS in four ONNX graphs
//! (duration predictor, text encoder, vector estimator run `steps` times,
//! vocoder), 44.1 kHz, ten preset voices. Ported from Supertone's sample
//! code (MIT) by way of the owner's evaluation lab.
//!
//! It makes a sentence whole, not frame by frame, so `speak` gives it as
//! one chunk.

use std::collections::HashMap;
use std::path::Path;

use ort::{inputs, session::Session, value::Tensor};
use serde::Deserialize;
use unicode_normalization::UnicodeNormalization as _;

use super::{Result, Synthesizer, err, session};
use crate::catalog::Model;

#[derive(Deserialize)]
struct Config {
    ae: Ae,
    ttl: Ttl,
}
#[derive(Deserialize)]
struct Ae {
    sample_rate: u32,
    base_chunk_size: usize,
}
#[derive(Deserialize)]
struct Ttl {
    latent_dim: usize,
    chunk_compress_factor: usize,
}

#[derive(Deserialize)]
struct StyleFile {
    style_ttl: StyleTensor,
    style_dp: StyleTensor,
}
#[derive(Deserialize)]
struct StyleTensor {
    data: serde_json::Value,
    dims: Vec<usize>,
}

struct Style {
    ttl: (Vec<usize>, Vec<f32>),
    dp: (Vec<usize>, Vec<f32>),
}

pub struct Supertonic {
    config: Config,
    indexer: Vec<i64>,
    duration: Session,
    encoder: Session,
    estimator: Session,
    vocoder: Session,
    dir: std::path::PathBuf,
    styles: HashMap<String, Style>,
    steps: usize,
    speed: f32,
    rng: Rng,
}

fn flatten(v: &serde_json::Value, out: &mut Vec<f32>) {
    match v {
        serde_json::Value::Array(a) => a.iter().for_each(|x| flatten(x, out)),
        serde_json::Value::Number(n) => out.push(n.as_f64().unwrap_or(0.0) as f32),
        _ => {}
    }
}

impl Supertonic {
    pub fn open(dir: &Path, model: &Model) -> Result<Supertonic> {
        let read = |name: &str| std::fs::read(dir.join(name)).map_err(|e| format!("{name}: {e}"));
        let config: Config = serde_json::from_slice(&read("tts.json")?).map_err(err)?;
        let indexer: Vec<i64> =
            serde_json::from_slice(&read("unicode_indexer.json")?).map_err(err)?;
        let opt = |k: &str, d: f64| model.options.get(k).and_then(|v| v.as_f64()).unwrap_or(d);
        Ok(Supertonic {
            config,
            indexer,
            duration: session(&dir.join("duration_predictor.onnx"))?,
            encoder: session(&dir.join("text_encoder.onnx"))?,
            estimator: session(&dir.join("vector_estimator.onnx"))?,
            vocoder: session(&dir.join("vocoder.onnx"))?,
            dir: dir.to_path_buf(),
            styles: HashMap::new(),
            steps: opt("steps", 8.0) as usize,
            speed: opt("speed", 1.05) as f32,
            rng: Rng(0x9E37_79B9_7F4A_7C15),
        })
    }

    fn style(&mut self, voice: &str) -> Result<&Style> {
        if !self.styles.contains_key(voice) {
            if voice.is_empty() || !voice.chars().all(|c| c.is_ascii_alphanumeric()) {
                return Err(format!("no voice {voice:?}"));
            }
            let bytes = std::fs::read(self.dir.join("voices").join(format!("{voice}.json")))
                .map_err(|_| format!("no voice {voice:?}"))?;
            let f: StyleFile = serde_json::from_slice(&bytes).map_err(err)?;
            let take = |t: StyleTensor| {
                let mut v = Vec::new();
                flatten(&t.data, &mut v);
                (t.dims, v)
            };
            self.styles.insert(
                voice.to_string(),
                Style {
                    ttl: take(f.style_ttl),
                    dp: take(f.style_dp),
                },
            );
        }
        Ok(&self.styles[voice])
    }

    fn ids(&self, text: &str, lang: &str) -> Vec<i64> {
        let processed = preprocess(text, lang);
        processed
            .chars()
            .map(|c| {
                self.indexer
                    .get(c as usize)
                    .copied()
                    .filter(|&v| v >= 0)
                    .unwrap_or(0)
            })
            .collect()
    }
}

impl Synthesizer for Supertonic {
    fn rate(&self) -> u32 {
        self.config.ae.sample_rate
    }

    fn speak(
        &mut self,
        text: &str,
        lang: &str,
        voice: &str,
        out: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<()> {
        let ids = self.ids(text, lang);
        let n = ids.len();
        let (steps, speed, rate) = (self.steps, self.speed, self.config.ae.sample_rate);
        let base = self.config.ae.base_chunk_size;
        let ccf = self.config.ttl.chunk_compress_factor;
        let dim = self.config.ttl.latent_dim * ccf;
        let (ttl, dp) = {
            let s = self.style(voice)?;
            (s.ttl.clone(), s.dp.clone())
        };
        let text_ids = || Tensor::from_array(([1usize, n], ids.clone())).map_err(err);
        let text_mask = || Tensor::from_array(([1usize, 1, n], vec![1f32; n])).map_err(err);
        let style_ttl = || Tensor::from_array((ttl.0.clone(), ttl.1.clone())).map_err(err);

        let seconds = {
            let o = self
                .duration
                .run(inputs! {
                    "text_ids" => text_ids()?,
                    "style_dp" => Tensor::from_array((dp.0.clone(), dp.1.clone())).map_err(err)?,
                    "text_mask" => text_mask()?,
                })
                .map_err(err)?;
            o["duration"].try_extract_tensor::<f32>().map_err(err)?.1[0] / speed
        };
        let emb = {
            let o = self
                .encoder
                .run(inputs! { "text_ids" => text_ids()?, "style_ttl" => style_ttl()?, "text_mask" => text_mask()? })
                .map_err(err)?;
            let (shape, data) = o["text_emb"].try_extract_tensor::<f32>().map_err(err)?;
            (
                shape.iter().map(|&d| d as usize).collect::<Vec<_>>(),
                data.to_vec(),
            )
        };
        let samples = (seconds.max(0.1) * rate as f32) as usize;
        let frames = samples.div_ceil(base * ccf);
        let mut latent: Vec<f32> = (0..dim * frames).map(|_| self.rng.normal()).collect();
        for step in 0..steps {
            let o = self
                .estimator
                .run(inputs! {
                    "noisy_latent" => Tensor::from_array(([1usize, dim, frames], latent)).map_err(err)?,
                    "text_emb" => Tensor::from_array((emb.0.clone(), emb.1.clone())).map_err(err)?,
                    "style_ttl" => style_ttl()?,
                    "text_mask" => text_mask()?,
                    "latent_mask" => Tensor::from_array(([1usize, 1, frames], vec![1f32; frames])).map_err(err)?,
                    "total_step" => Tensor::from_array(([1usize], vec![steps as f32])).map_err(err)?,
                    "current_step" => Tensor::from_array(([1usize], vec![step as f32])).map_err(err)?,
                })
                .map_err(err)?;
            latent = o["denoised_latent"]
                .try_extract_tensor::<f32>()
                .map_err(err)?
                .1
                .to_vec();
        }
        let o = self
            .vocoder
            .run(inputs! { "latent" => Tensor::from_array(([1usize, dim, frames], latent)).map_err(err)? })
            .map_err(err)?;
        let wav = o["wav_tts"].try_extract_tensor::<f32>().map_err(err)?.1;
        out(&wav[..samples.min(wav.len())]);
        Ok(())
    }
}

/// The text normalization of Supertone's sample code.
fn preprocess(text: &str, lang: &str) -> String {
    let mut t: String = text.nfkd().collect();
    t = t
        .chars()
        .filter(|&c| !matches!(c as u32, 0x1F300..=0x1FAFF | 0x2600..=0x27BF | 0x1F1E6..=0x1F1FF))
        .collect();
    for (from, to) in [
        ("–", "-"),
        ("‑", "-"),
        ("—", "-"),
        ("_", " "),
        ("“", "\""),
        ("”", "\""),
        ("‘", "'"),
        ("’", "'"),
        ("´", "'"),
        ("`", "'"),
        ("[", " "),
        ("]", " "),
        ("|", " "),
        ("/", " "),
        ("#", " "),
        ("→", " "),
        ("←", " "),
    ] {
        t = t.replace(from, to);
    }
    t.retain(|c| !matches!(c, '♥' | '☆' | '♡' | '©' | '\\'));
    for (from, to) in [
        ("@", " at "),
        ("e.g.,", "for example, "),
        ("i.e.,", "that is, "),
    ] {
        t = t.replace(from, to);
    }
    for p in [',', '.', '!', '?', ';', ':', '\''] {
        t = t.replace(&format!(" {p}"), &p.to_string());
    }
    while t.contains("\"\"") {
        t = t.replace("\"\"", "\"");
    }
    while t.contains("''") {
        t = t.replace("''", "'");
    }
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    let ends = ".!?;:,'\")]}…。」』】〉》›»";
    let t = if t.chars().last().is_some_and(|c| ends.contains(c)) {
        t
    } else {
        format!("{t}.")
    };
    format!("<{lang}>{t}</{lang}>")
}

/// splitmix64, with Box–Muller for normal samples.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }

    fn normal(&mut self) -> f32 {
        let u = self.next().max(1e-10);
        let v = self.next();
        ((-2.0 * u.ln()).sqrt() * (2.0 * std::f64::consts::PI * v).cos()) as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalization() {
        assert_eq!(preprocess("Hello , world", "en"), "<en>Hello, world.</en>");
        assert_eq!(
            preprocess("“Yes” — he said!", "en"),
            "<en>\"Yes\" - he said!</en>"
        );
    }
}
