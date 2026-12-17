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
                sound: None,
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
        let mut prev = usize::MAX;
        Ok(decode(
            lang,
            (0..t).filter_map(|f| {
                let row = &logits[f * vocab..(f + 1) * vocab];
                let best = row
                    .iter()
                    .enumerate()
                    .fold((0, f32::MIN), |b, (i, &v)| if v > b.1 { (i, v) } else { b })
                    .0;
                let previous = std::mem::replace(&mut prev, best);
                if best == previous || best == 0 {
                    return None;
                }
                self.tokens.get(best).map(String::as_str)
            }),
        ))
    }
}

fn decode<'a>(hint: Option<&str>, tokens: impl Iterator<Item = &'a str>) -> Transcript {
    let mut heard = None;
    let mut event = None;
    let mut text = String::new();
    // A SentencePiece boundary can separate two parts of 設定ファイル.
    // Suppress it only between Han/kana, preserving Korean and mixed text.
    let joined = |c: char| matches!(c as u32, 0x3005 | 0x3007 | 0x3041..=0x309F | 0x30A1..=0x30FE | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0x20000..=0x2FA1F);
    let mut spaces = 0;
    for tok in tokens {
        if let Some(tag) = tok.strip_prefix("<|").and_then(|t| t.strip_suffix("|>")) {
            if heard.is_none() && matches!(tag, "zh" | "en" | "yue" | "ja" | "ko") {
                heard = Some(tag.to_string());
            }
            if event.is_none()
                && matches!(
                    tag,
                    "Speech"
                        | "BGM"
                        | "Applause"
                        | "Laughter"
                        | "Cry"
                        | "Sneeze"
                        | "Breath"
                        | "Cough"
                )
            {
                event = Some(tag.to_string());
            }
            continue;
        }
        for c in tok.chars() {
            if c == '▁' {
                spaces += 1;
                continue;
            }
            let keep = matches!(heard.as_deref().or(hint), Some("ko" | "en"));
            if spaces > 0 && !text.is_empty() && (keep || !joined(c) || !text.ends_with(joined)) {
                text.extend(std::iter::repeat_n(' ', spaces));
            }
            spaces = 0;
            text.push(c);
        }
    }
    Transcript {
        text: text.trim().to_string(),
        lang: heard,
        sound: event,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_markers_do_not_split_japanese_or_chinese_words() {
        let t = decode(
            None,
            [
                "<|ja|>",
                "<|NEUTRAL|>",
                "▁設定",
                "▁",
                "ファイルを再",
                "▁起動",
            ]
            .into_iter(),
        );
        assert_eq!(t.lang.as_deref(), Some("ja"));
        assert_eq!(t.text, "設定ファイルを再起動");
        for (tokens, expected) in [
            ("▁打▁开▁Wi-Fi▁hotspot▁设置▁", "打开 Wi-Fi hotspot 设置"),
            ("<|ja|> 時▁々▁見▁ます。", "時々見ます。"),
            ("<|zh|> 二▁〇▁二▁六", "二〇二六"),
            ("<|ko|> ▁大韓民國▁政府", "大韓民國 政府"),
            ("▁오늘▁날씨▁20▁degrees", "오늘 날씨 20 degrees"),
        ] {
            assert_eq!(decode(None, tokens.split(' ')).text, expected);
        }
        assert_eq!(
            decode(Some("ko"), ["▁政府▁機關"].into_iter()).text,
            "政府 機關"
        );
        assert_eq!(decode(None, ["東京 大学"].into_iter()).text, "東京 大学");
    }
}
