//! Acoustic features the recognizers take.
//!
//! - [`Fbank`]: Kaldi-style log mel filterbank (SenseVoice), set up as
//!   sherpa-onnx sets it up for that model: 25 ms frames every 10 ms,
//!   edges snipped, DC removed, pre-emphasis 0.97, Hamming window, power
//!   spectrum, Kaldi mel scale from 20 Hz to Nyquist, natural log.

use std::sync::Arc;

use realfft::{RealFftPlanner, RealToComplex};

pub struct Fbank {
    frame: usize,
    shift: usize,
    fft_len: usize,
    window: Vec<f32>,
    /// Per mel bin: first FFT bin and weights.
    banks: Vec<(usize, Vec<f32>)>,
    fft: Arc<dyn RealToComplex<f32>>,
}

fn kaldi_mel(hz: f32) -> f32 {
    1127.0 * (1.0 + hz / 700.0).ln()
}

impl Fbank {
    pub fn new(rate: u32, bins: usize) -> Fbank {
        let frame = (rate as f32 * 0.025) as usize;
        let shift = (rate as f32 * 0.010) as usize;
        let fft_len = frame.next_power_of_two();
        let window = (0..frame)
            .map(|i| {
                0.54 - 0.46 * (2.0 * std::f32::consts::PI * i as f32 / (frame - 1) as f32).cos()
            })
            .collect();
        let nyquist = rate as f32 / 2.0;
        let (low, high) = (kaldi_mel(20.0), kaldi_mel(nyquist));
        let delta = (high - low) / (bins + 1) as f32;
        let bin_width = rate as f32 / fft_len as f32;
        let banks = (0..bins)
            .map(|m| {
                let left = low + m as f32 * delta;
                let center = left + delta;
                let right = center + delta;
                let mut first = None;
                let mut weights = Vec::new();
                for j in 0..fft_len / 2 {
                    let mel = kaldi_mel(j as f32 * bin_width);
                    if mel > left && mel < right {
                        let w = if mel <= center {
                            (mel - left) / (center - left)
                        } else {
                            (right - mel) / (right - center)
                        };
                        first.get_or_insert(j);
                        weights.push(w);
                    } else if first.is_some() {
                        break;
                    }
                }
                (first.unwrap_or(0), weights)
            })
            .collect();
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(fft_len);
        Fbank {
            frame,
            shift,
            fft_len,
            window,
            banks,
            fft,
        }
    }

    /// Frames × bins, row-major. `samples` in the scale the model wants
    /// (SenseVoice: int16 range).
    pub fn compute(&self, samples: &[f32]) -> (usize, Vec<f32>) {
        if samples.len() < self.frame {
            return (0, Vec::new());
        }
        let frames = 1 + (samples.len() - self.frame) / self.shift;
        let bins = self.banks.len();
        let mut out = vec![0f32; frames * bins];
        let mut buf = vec![0f32; self.fft_len];
        let mut spectrum = self.fft.make_output_vec();
        let mut scratch = self.fft.make_scratch_vec();
        let mut power = vec![0f32; self.fft_len / 2 + 1];
        for f in 0..frames {
            let x = &samples[f * self.shift..f * self.shift + self.frame];
            let mean = x.iter().sum::<f32>() / self.frame as f32;
            buf[..self.frame]
                .iter_mut()
                .zip(x)
                .for_each(|(b, v)| *b = v - mean);
            for i in (1..self.frame).rev() {
                buf[i] -= 0.97 * buf[i - 1];
            }
            buf[0] -= 0.97 * buf[0];
            buf[..self.frame]
                .iter_mut()
                .zip(&self.window)
                .for_each(|(b, w)| *b *= w);
            buf[self.frame..].iter_mut().for_each(|b| *b = 0.0);
            self.fft
                .process_with_scratch(&mut buf, &mut spectrum, &mut scratch)
                .expect("fft sizes match");
            power
                .iter_mut()
                .zip(&spectrum)
                .for_each(|(p, c)| *p = c.norm_sqr());
            let row = &mut out[f * bins..(f + 1) * bins];
            for (m, (first, weights)) in self.banks.iter().enumerate() {
                let e: f32 = weights
                    .iter()
                    .zip(&power[*first..])
                    .map(|(w, p)| w * p)
                    .sum();
                row[m] = e.max(f32::EPSILON).ln();
            }
        }
        (frames, out)
    }
}
