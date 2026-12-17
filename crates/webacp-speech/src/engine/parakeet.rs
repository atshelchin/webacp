//! Parakeet TDT 0.6B v3 (NVIDIA): a token-and-duration transducer for 25
//! European languages, as k2-fsa exported it (encoder, decoder, joiner;
//! int8). Front end and greedy TDT search as sherpa-onnx runs this export:
//! 128-bin fbank with librosa's filters (`FbankOptions::nemo`), each bin normalized over the
//! recording; the joiner gives token logits then duration logits, the
//! duration (frames to skip) is the arg-max of the latter.

use std::path::Path;

use ort::{inputs, session::Session, value::Tensor};

use super::sensevoice::read_tokens;
use super::{Recognizer, Result, Transcript, err, session};
use crate::features::{Fbank, FbankOptions, normalize_per_feature};

/// The prediction network's LSTM state: hidden and cell.
type State = (Vec<f32>, Vec<f32>);

/// At most this many tokens on one frame before moving on.
const MAX_TOKENS_PER_FRAME: usize = 5;

pub struct Parakeet {
    encoder: Session,
    decoder: Session,
    joiner: Session,
    tokens: Vec<String>,
    fbank: Fbank,
    /// The blank token: the last of the vocabulary.
    blank: usize,
    hidden: usize,
    layers: usize,
}

impl Parakeet {
    pub fn open(dir: &Path) -> Result<Parakeet> {
        let encoder = session(&dir.join("encoder.int8.onnx"))?;
        let meta = encoder.metadata().map_err(err)?;
        let get = |k: &str| -> Result<usize> {
            meta.custom(k)
                .ok_or_else(|| format!("Parakeet model: no {k}"))?
                .trim()
                .parse()
                .map_err(err)
        };
        let (vocab, bins, hidden, layers) = (
            get("vocab_size")?,
            get("feat_dim")?,
            get("pred_hidden")?,
            get("pred_rnn_layers")?,
        );
        if meta.custom("normalize_type").as_deref() != Some("per_feature") {
            return Err("Parakeet model: only per-feature normalization is supported".into());
        }
        drop(meta);
        Ok(Parakeet {
            encoder,
            decoder: session(&dir.join("decoder.int8.onnx"))?,
            joiner: session(&dir.join("joiner.int8.onnx"))?,
            tokens: read_tokens(&dir.join("tokens.txt"))?,
            fbank: Fbank::new(16_000, FbankOptions::nemo(bins)),
            blank: vocab,
            hidden,
            layers,
        })
    }

    /// The prediction network after `token`: its output and new state.
    fn predict(&mut self, token: usize, state: State) -> Result<(Vec<f32>, State)> {
        let shape = [self.layers, 1, self.hidden];
        let o = self
            .decoder
            .run(inputs! {
                "targets" => Tensor::from_array(([1usize, 1], vec![token as i32])).map_err(err)?,
                "target_length" => Tensor::from_array(([1usize], vec![1i32])).map_err(err)?,
                "states.1" => Tensor::from_array((shape, state.0)).map_err(err)?,
                "onnx::Slice_3" => Tensor::from_array((shape, state.1)).map_err(err)?,
            })
            .map_err(err)?;
        let out = o["outputs"]
            .try_extract_tensor::<f32>()
            .map_err(err)?
            .1
            .to_vec();
        let h = o["states"]
            .try_extract_tensor::<f32>()
            .map_err(err)?
            .1
            .to_vec();
        let c = o["162"]
            .try_extract_tensor::<f32>()
            .map_err(err)?
            .1
            .to_vec();
        Ok((out, (h, c)))
    }
}

impl Recognizer for Parakeet {
    fn transcribe(&mut self, samples: &[f32], _lang: Option<&str>) -> Result<Transcript> {
        let (frames, mut feats) = self.fbank.compute(samples);
        let bins = self.fbank.bins();
        if frames == 0 {
            return Ok(Transcript {
                text: String::new(),
                lang: None,
                sound: None,
            });
        }
        normalize_per_feature(&mut feats, frames, bins);
        // The encoder takes [1, bins, frames].
        let mut x = vec![0f32; bins * frames];
        for f in 0..frames {
            for b in 0..bins {
                x[b * frames + f] = feats[f * bins + b];
            }
        }
        let (dim, steps, enc) = {
            let o = self
                .encoder
                .run(inputs! {
                    "audio_signal" => Tensor::from_array(([1usize, bins, frames], x)).map_err(err)?,
                    "length" => Tensor::from_array(([1usize], vec![frames as i64])).map_err(err)?,
                })
                .map_err(err)?;
            let (shape, data) = o["outputs"].try_extract_tensor::<f32>().map_err(err)?;
            let len = o["encoded_lengths"]
                .try_extract_tensor::<i64>()
                .map_err(err)?
                .1[0] as usize;
            let (dim, t) = (shape[1] as usize, shape[2] as usize);
            // [1, dim, t] → rows of `dim` per step.
            let mut rows = vec![0f32; dim * t];
            for d in 0..dim {
                for s in 0..t {
                    rows[s * dim + d] = data[d * t + s];
                }
            }
            (dim, len.min(t), rows)
        };

        let zeros = vec![0f32; self.layers * self.hidden];
        let (mut pred, mut state) = self.predict(self.blank, (zeros.clone(), zeros))?;
        let vocab = self.blank + 1;
        let mut ids = Vec::new();
        let mut t = 0;
        let mut on_frame = 0;
        while t < steps {
            let logits = {
                let o = self
                    .joiner
                    .run(inputs! {
                        "encoder_outputs" => Tensor::from_array(([1usize, dim, 1], enc[t * dim..(t + 1) * dim].to_vec())).map_err(err)?,
                        "decoder_outputs" => Tensor::from_array(([1usize, self.hidden, 1], pred.clone())).map_err(err)?,
                    })
                    .map_err(err)?;
                o["outputs"]
                    .try_extract_tensor::<f32>()
                    .map_err(err)?
                    .1
                    .to_vec()
            };
            let argmax = |v: &[f32]| {
                v.iter()
                    .enumerate()
                    .fold((0, f32::MIN), |b, (i, &x)| if x > b.1 { (i, x) } else { b })
                    .0
            };
            let token = argmax(&logits[..vocab]);
            let mut skip = argmax(&logits[vocab..]);
            if token != self.blank {
                ids.push(token);
                (pred, state) = self.predict(token, state)?;
                on_frame += 1;
            }
            if skip > 0 {
                on_frame = 0;
            }
            if on_frame >= MAX_TOKENS_PER_FRAME || (token == self.blank && skip == 0) {
                on_frame = 0;
                skip = 1;
            }
            t += skip;
        }
        let text: String = ids
            .iter()
            .map(|&i| self.tokens.get(i).map(String::as_str).unwrap_or(""))
            .collect();
        Ok(Transcript {
            text: text.replace('▁', " ").trim().to_string(),
            lang: None,
            sound: None,
        })
    }
}
