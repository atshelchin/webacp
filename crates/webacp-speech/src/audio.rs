//! Audio in and out: WAV decoding, sample-rate conversion (streaming, so
//! chunks of speech join without clicks), and 16-bit PCM for the page.

use base64::Engine as _;

/// Mono samples in −1..1 at `rate`.
pub struct Pcm {
    pub rate: u32,
    pub samples: Vec<f32>,
}

/// Decode a WAV file (PCM 8/16/24/32-bit or 32-bit float, any channels,
/// mixed down to mono).
pub fn read_wav(bytes: &[u8]) -> Result<Pcm, String> {
    let bad = || "not a WAV file".to_string();
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(bad());
    }
    let (mut format, mut channels, mut rate, mut bits) = (0u16, 0u16, 0u32, 0u16);
    let mut data: Option<&[u8]> = None;
    let mut at = 12usize;
    while at.saturating_add(8) <= bytes.len() {
        let id = &bytes[at..at + 4];
        let len = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
        let body_start = at + 8;
        let body_end = body_start.saturating_add(len).min(bytes.len());
        let body = &bytes[body_start..body_end];
        match id {
            b"fmt " if body.len() >= 16 => {
                format = u16::from_le_bytes([body[0], body[1]]);
                channels = u16::from_le_bytes([body[2], body[3]]);
                rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
                bits = u16::from_le_bytes([body[14], body[15]]);
                if format == 0xFFFE && body.len() >= 26 {
                    format = u16::from_le_bytes([body[24], body[25]]); // WAVE_FORMAT_EXTENSIBLE
                }
            }
            b"data" => data = Some(body),
            _ => {}
        }
        let Some(next) = body_start
            .checked_add(len)
            .and_then(|n| n.checked_add(len & 1))
        else {
            break;
        };
        at = next;
    }
    let data = data.ok_or_else(bad)?;
    if channels == 0 || !(4_000..=192_000).contains(&rate) {
        return Err(bad());
    }
    let width = (bits as usize).div_ceil(8);
    let frame = width * channels as usize;
    if frame == 0 {
        return Err(bad());
    }
    let sample = |s: &[u8]| -> Result<f32, String> {
        Ok(match (format, bits) {
            (1, 8) => (s[0] as f32 - 128.0) / 128.0,
            (1, 16) => i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0,
            (1, 24) => (i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8) as f32 / 8_388_608.0,
            (1, 32) => i32::from_le_bytes(s.try_into().unwrap()) as f32 / 2_147_483_648.0,
            (3, 32) => f32::from_le_bytes(s.try_into().unwrap()),
            _ => {
                return Err(format!(
                    "unsupported WAV encoding (format {format}, {bits} bits)"
                ));
            }
        })
    };
    let mut samples = Vec::with_capacity(data.len() / frame);
    for f in data.chunks_exact(frame) {
        let mut sum = 0.0;
        for c in f.chunks_exact(width) {
            sum += sample(c)?;
        }
        samples.push(sum / channels as f32);
    }
    Ok(Pcm { rate, samples })
}

pub fn wav_bytes(samples: &[f32], rate: u32) -> Vec<u8> {
    let data = pcm16(samples);
    let mut out = Vec::with_capacity(44 + data.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(&data);
    out
}

/// 16-bit little-endian PCM.
pub fn pcm16(samples: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for s in samples {
        out.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
    }
    out
}

pub fn pcm16_base64(samples: &[f32]) -> String {
    base64::engine::general_purpose::STANDARD.encode(pcm16(samples))
}

/// Whole-buffer conversion.
pub fn resample(samples: &[f32], from: u32, to: u32) -> Vec<f32> {
    let mut r = Resampler::new(from, to);
    let mut out = r.process(samples);
    out.extend(r.flush());
    out
}

const HALF: usize = 24; // taps on each side
const PHASES: usize = 512;

/// Windowed-sinc sample-rate converter that keeps its history between
/// calls, so a stream converted chunk by chunk is the same as converted
/// whole.
pub struct Resampler(Option<Sinc>);

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        // Native-rate speech must not be filtered or held back for lookahead.
        Self((from != to).then(|| Sinc::new(from, to)))
    }

    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        match &mut self.0 {
            Some(filter) => filter.process(input),
            None => input.to_vec(),
        }
    }

    pub fn flush(&mut self) -> Vec<f32> {
        self.0.as_mut().map(Sinc::flush).unwrap_or_default()
    }
}

struct Sinc {
    step: f64,
    table: std::sync::Arc<Vec<f32>>,
    buf: Vec<f32>,
    /// Position of the next output sample, in input samples from `buf[0]`.
    t: f64,
    /// Input samples received, output samples given, in all.
    received: u64,
    emitted: u64,
}

type SincTableCache =
    std::sync::Mutex<std::collections::HashMap<(u32, u32), std::sync::Arc<Vec<f32>>>>;

fn sinc_table(from: u32, to: u32) -> std::sync::Arc<Vec<f32>> {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};
    static TABLES: OnceLock<SincTableCache> = OnceLock::new();
    let cache = TABLES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(existing) = cache.lock().unwrap().get(&(from, to)).cloned() {
        return existing;
    }
    let step = from as f64 / to as f64;
    let cutoff = (1.0 / step).min(1.0) * 0.94;
    let mut table = vec![0f32; (PHASES + 1) * 2 * HALF];
    for p in 0..=PHASES {
        let frac = p as f64 / PHASES as f64;
        for k in 0..2 * HALF {
            // tap k sits at input offset (k - HALF + 1) from floor(t)
            let x = (k as f64 - HALF as f64 + 1.0) - frac;
            let sinc = if x.abs() < 1e-9 {
                cutoff
            } else {
                (std::f64::consts::PI * cutoff * x).sin() / (std::f64::consts::PI * x)
            };
            let w = x / HALF as f64; // −1..1 over the taps
            let blackman = if w.abs() >= 1.0 {
                0.0
            } else {
                0.42 + 0.5 * (std::f64::consts::PI * w).cos()
                    + 0.08 * (2.0 * std::f64::consts::PI * w).cos()
            };
            table[p * 2 * HALF + k] = (sinc * blackman) as f32;
        }
    }
    let arc = Arc::new(table);
    let mut map = cache.lock().unwrap();
    if map.len() < 32 {
        map.insert((from, to), arc.clone());
    }
    arc
}

impl Sinc {
    fn new(from: u32, to: u32) -> Self {
        let step = from as f64 / to as f64;
        // Start with HALF−1 zeros of history so the first output sits on the first input.
        Self {
            step,
            table: sinc_table(from, to),
            buf: vec![0.0; HALF - 1],
            t: (HALF - 1) as f64,
            received: 0,
            emitted: 0,
        }
    }

    fn produce(&mut self, until: usize) -> Vec<f32> {
        let mut out = Vec::new();
        while (self.t.floor() as usize) + HALF < until {
            let base = self.t.floor() as usize;
            let frac = self.t - base as f64;
            let phase = ((frac * PHASES as f64).round() as usize).min(PHASES);
            let taps = &self.table[phase * 2 * HALF..(phase + 1) * 2 * HALF];
            let window = &self.buf[base + 1 - HALF..base + 1 + HALF];
            out.push(window.iter().zip(taps).map(|(a, b)| a * b).sum());
            self.t += self.step;
        }
        out
    }

    fn process(&mut self, input: &[f32]) -> Vec<f32> {
        self.buf.extend_from_slice(input);
        self.received += input.len() as u64;
        let out = self.produce(self.buf.len());
        self.emitted += out.len() as u64;
        let keep_from = (self.t.floor() as usize).saturating_sub(HALF - 1);
        if keep_from > 0 {
            self.buf.drain(..keep_from);
            self.t -= keep_from as f64;
        }
        out
    }

    /// The rest, up to the end of the input (`ceil(input × to / from)` samples in all).
    fn flush(&mut self) -> Vec<f32> {
        self.buf.extend(std::iter::repeat_n(0.0, HALF + 1));
        let mut out = self.produce(self.buf.len());
        let expected = (self.received as f64 / self.step).ceil() as u64;
        out.truncate(expected.saturating_sub(self.emitted) as usize);
        self.emitted += out.len() as u64;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(rate: u32, hz: f32, seconds: f32) -> Vec<f32> {
        (0..(rate as f32 * seconds) as usize)
            .map(|i| (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin() * 0.5)
            .collect()
    }

    #[test]
    fn resampling_keeps_length_and_tone() {
        let input = tone(44_100, 440.0, 1.0);
        let out = resample(&input, 44_100, 24_000);
        assert!((out.len() as i64 - 24_000).abs() <= 30, "{}", out.len());
        let expected = tone(24_000, 440.0, 1.0);
        let err: f32 = out[100..23_000]
            .iter()
            .zip(&expected[100..23_000])
            .map(|(a, b)| (a - b).abs())
            .fold(0.0, f32::max);
        assert!(err < 0.02, "max error {err}");
    }

    #[test]
    fn native_speech_passes_through_a_frame_at_a_time() {
        let rate = crate::worker::RATE;
        let frame = tone(rate, 440., 0.04);
        let mut stream = Resampler::new(rate, rate);
        let first = stream.process(&frame);
        assert_eq!(first.len(), frame.len(), "send the first 40 ms immediately");
        assert_eq!(first, frame);
        assert_eq!(stream.process(&frame), frame);
        assert!(stream.flush().is_empty());
    }

    #[test]
    fn chunked_is_the_same_as_whole() {
        let input = tone(48_000, 300.0, 0.5);
        let whole = resample(&input, 48_000, 24_000);
        let mut r = Resampler::new(48_000, 24_000);
        let mut chunked = Vec::new();
        for c in input.chunks(1_234) {
            chunked.extend(r.process(c));
        }
        chunked.extend(r.flush());
        assert_eq!(whole.len(), chunked.len());
        for (a, b) in whole.iter().zip(&chunked) {
            assert!((a - b).abs() < 1e-6);
        }
    }

    #[test]
    fn wav_round_trip() {
        let input = tone(16_000, 200.0, 0.1);
        let pcm = read_wav(&wav_bytes(&input, 16_000)).unwrap();
        assert_eq!(pcm.rate, 16_000);
        assert_eq!(pcm.samples.len(), input.len());
        assert!(
            pcm.samples
                .iter()
                .zip(&input)
                .all(|(a, b)| (a - b).abs() < 1e-4)
        );
    }
}
