//! Acoustic features the recognizers take: Kaldi-style log mel filterbank
//! ([`Fbank`]), set up the way sherpa-onnx sets it up for each model, so
//! the models hear what they were checked with:
//!
//! - SenseVoice ([`FbankOptions::sensevoice`]): 80 bins, Hamming window,
//!   edges snipped, 20 Hz to Nyquist, log floored at ε.
//!   DC removed, Kaldi mel scale.
//! - Parakeet ([`FbankOptions::nemo`]): 128 bins, Povey window, edges not
//!   snipped (reflected), 0 Hz to Nyquist − 400 Hz, log(x + 2⁻²⁴), DC kept,
//!   librosa's mel filters (Slaney scale and area normalization), as
//!   sherpa-onnx's `OfflineRecognizerTransducerNeMoImpl::PostInit` sets
//!   kaldi-native-fbank up (`low_freq = 0`, `is_librosa`, no
//!   `remove_dc_offset`). With Kaldi's filters and DC removal instead, the
//!   model heard a room's faint noise badly: whole sentences came back as
//!   half of one, or nothing.
//!
//! Both: 25 ms frames every 10 ms, pre-emphasis 0.97, power spectrum.

use std::sync::Arc;

use realfft::{RealFftPlanner, RealToComplex};

#[derive(Clone, Copy)]
pub enum Window {
    Hamming,
    Povey,
}

#[derive(Clone, Copy)]
pub struct FbankOptions {
    pub bins: usize,
    pub window: Window,
    pub snip_edges: bool,
    pub low_hz: f32,
    /// Above 0: the top; 0 or below: Nyquist plus this.
    pub high_hz: f32,
    /// true: log(x + ε/2) (NeMo); false: log(max(x, ε)) (Kaldi).
    pub additive_log_guard: bool,
    /// Subtract each frame's mean before pre-emphasis (Kaldi).
    pub remove_dc: bool,
    /// librosa's mel filters (Slaney mel scale, each triangle normalized by
    /// its width, up to and including the Nyquist bin); else Kaldi's.
    pub librosa: bool,
}

impl FbankOptions {
    pub fn sensevoice() -> FbankOptions {
        FbankOptions {
            bins: 80,
            window: Window::Hamming,
            snip_edges: true,
            low_hz: 20.0,
            high_hz: 0.0,
            additive_log_guard: false,
            remove_dc: true,
            librosa: false,
        }
    }

    pub fn nemo(bins: usize) -> FbankOptions {
        FbankOptions {
            bins,
            window: Window::Povey,
            snip_edges: false,
            low_hz: 0.0,
            high_hz: -400.0,
            additive_log_guard: true,
            remove_dc: false,
            librosa: true,
        }
    }
}

pub struct Fbank {
    opts: FbankOptions,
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

/// The Slaney mel scale (librosa's default): linear to 1 kHz, logarithmic above.
fn slaney_mel(hz: f32) -> f32 {
    if hz <= 1000.0 {
        hz * 3.0 / 200.0
    } else {
        15.0 + 14.545_079 * (hz / 1000.0).ln()
    }
}

fn slaney_hz(mel: f32) -> f32 {
    if mel <= 15.0 {
        200.0 / 3.0 * mel
    } else {
        1000.0 * ((mel - 15.0) * 0.068_751_78).exp()
    }
}

/// librosa's filters as kaldi-native-fbank makes them (`InitLibrosaMelBanks`):
/// triangles in Hz between Slaney-mel-spaced edges, over the FFT bins up to
/// and including Nyquist, each scaled by 2 / its width (area normalization).
fn librosa_banks(
    bins: usize,
    low: f32,
    high: f32,
    bin_width: f32,
    fft_bins: usize,
) -> Vec<(usize, Vec<f32>)> {
    let (mel_low, mel_high) = (slaney_mel(low), slaney_mel(high));
    let delta = (mel_high - mel_low) / (bins + 1) as f32;
    (0..bins)
        .map(|m| {
            let left = slaney_hz(mel_low + m as f32 * delta);
            let center = slaney_hz(mel_low + (m + 1) as f32 * delta);
            let right = slaney_hz(mel_low + (m + 2) as f32 * delta);
            let mut first = None;
            let mut weights = Vec::new();
            for j in 0..=fft_bins {
                let hz = bin_width * j as f32;
                if hz > left && hz < right {
                    let w = if hz <= center {
                        (hz - left) / (center - left)
                    } else {
                        (right - hz) / (right - center)
                    };
                    first.get_or_insert(j);
                    weights.push(w * 2.0 / (right - left));
                } else if first.is_some() {
                    break;
                }
            }
            (first.unwrap_or(0), weights)
        })
        .collect()
}

impl Fbank {
    pub fn new(rate: u32, opts: FbankOptions) -> Fbank {
        let frame = (rate as f32 * 0.025) as usize;
        let shift = (rate as f32 * 0.010) as usize;
        let fft_len = frame.next_power_of_two();
        let a = 2.0 * std::f64::consts::PI / (frame - 1) as f64;
        let window = (0..frame)
            .map(|i| match opts.window {
                Window::Hamming => (0.54 - 0.46 * (a * i as f64).cos()) as f32,
                Window::Povey => (0.5 - 0.5 * (a * i as f64).cos()).powf(0.85) as f32,
            })
            .collect();
        let nyquist = rate as f32 / 2.0;
        let high = if opts.high_hz > 0.0 {
            opts.high_hz
        } else {
            nyquist + opts.high_hz
        };
        let bin_width = rate as f32 / fft_len as f32;
        let banks = if opts.librosa {
            librosa_banks(opts.bins, opts.low_hz, high, bin_width, fft_len / 2)
        } else {
            Self::kaldi_banks(opts.bins, opts.low_hz, high, bin_width, fft_len / 2)
        };
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(fft_len);
        Fbank {
            opts,
            frame,
            shift,
            fft_len,
            window,
            banks,
            fft,
        }
    }

    /// Kaldi's filters: triangles on the Kaldi mel scale, over the FFT bins below Nyquist.
    fn kaldi_banks(
        bins: usize,
        low: f32,
        high: f32,
        bin_width: f32,
        fft_bins: usize,
    ) -> Vec<(usize, Vec<f32>)> {
        let (low, high) = (kaldi_mel(low), kaldi_mel(high));
        let delta = (high - low) / (bins + 1) as f32;
        (0..bins)
            .map(|m| {
                let left = low + m as f32 * delta;
                let center = left + delta;
                let right = center + delta;
                let mut first = None;
                let mut weights = Vec::new();
                for j in 0..fft_bins {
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
            .collect()
    }

    pub fn bins(&self) -> usize {
        self.opts.bins
    }

    /// Frames × bins, row-major. `samples` in the scale the model wants.
    pub fn compute(&self, samples: &[f32]) -> (usize, Vec<f32>) {
        let n = samples.len();
        let frames = if self.opts.snip_edges {
            if n < self.frame {
                0
            } else {
                1 + (n - self.frame) / self.shift
            }
        } else {
            (n + self.shift / 2) / self.shift
        };
        if n == 0 {
            return (0, Vec::new());
        }
        let bins = self.opts.bins;
        let mut out = vec![0f32; frames * bins];
        let mut buf = vec![0f32; self.fft_len];
        let mut spectrum = self.fft.make_output_vec();
        let mut scratch = self.fft.make_scratch_vec();
        let mut power = vec![0f32; self.fft_len / 2 + 1];
        for f in 0..frames {
            // Kaldi's ExtractWindow: snipped edges start at f × shift; otherwise frames are
            // centred on (f + ½) × shift and samples past either end are reflected.
            let start = if self.opts.snip_edges {
                (f * self.shift) as i64
            } else {
                (f * self.shift + self.shift / 2) as i64 - (self.frame / 2) as i64
            };
            for (i, b) in buf[..self.frame].iter_mut().enumerate() {
                let mut s = start + i as i64;
                while s < 0 || s >= n as i64 {
                    s = if s < 0 { -s - 1 } else { 2 * n as i64 - 1 - s };
                }
                *b = samples[s as usize];
            }
            if self.opts.remove_dc {
                let mean = buf[..self.frame].iter().sum::<f32>() / self.frame as f32;
                buf[..self.frame].iter_mut().for_each(|b| *b -= mean);
            }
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
                row[m] = if self.opts.additive_log_guard {
                    (e + f32::EPSILON / 2.0).ln()
                } else {
                    e.max(f32::EPSILON).ln()
                };
            }
        }
        (frames, out)
    }
}

/// NeMo's per-feature normalization, as sherpa-onnx does it: each bin to
/// zero mean and unit (population) deviation over the frames, + 1e-5.
pub fn normalize_per_feature(x: &mut [f32], frames: usize, bins: usize) {
    if frames == 0 {
        return;
    }
    for b in 0..bins {
        let mean = (0..frames).map(|f| x[f * bins + b]).sum::<f32>() / frames as f32;
        let var = (0..frames)
            .map(|f| (x[f * bins + b] - mean).powi(2))
            .sum::<f32>()
            / frames as f32;
        let inv = 1.0 / (var.sqrt() + 1e-5);
        for f in 0..frames {
            x[f * bins + b] = (x[f * bins + b] - mean) * inv;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() <= 1e-4 * b.abs().max(1e-6)
    }

    #[test]
    fn the_slaney_mel_scale() {
        assert_eq!(slaney_mel(1000.0), 15.0);
        assert!((slaney_mel(6400.0) - 42.0).abs() < 1e-4);
        for hz in [0.0, 300.0, 1000.0, 2500.0, 7600.0] {
            assert!((slaney_hz(slaney_mel(hz)) - hz).abs() < 0.01, "{hz}");
        }
    }

    /// Parakeet's filters against librosa's own (`librosa-mel-128.in`, made
    /// with librosa.filters.mel): where each starts, its sum, its peak, and
    /// five of them weight by weight.
    // The tables are librosa's numbers as it printed them: more digits than
    // an f32 holds, kept so they can be compared with librosa's output.
    #[test]
    #[allow(clippy::excessive_precision)]
    fn parakeets_filters_are_librosas() {
        const LIBROSA: [(i32, f32, f32); 128] = include!("librosa-mel-128.in");
        const ROWS: [(usize, &[f32]); 5] = include!("librosa-mel-128-rows.in");
        let opts = FbankOptions::nemo(128);
        let fbank = Fbank::new(16_000, opts);
        assert!(!opts.remove_dc && opts.librosa && opts.low_hz == 0.0);
        assert_eq!(fbank.banks.len(), 128);
        for (m, ((first, weights), (want_first, sum, max))) in
            fbank.banks.iter().zip(LIBROSA).enumerate()
        {
            assert_eq!(*first as i32, want_first, "filter {m} starts");
            assert!(
                close(weights.iter().sum(), sum),
                "filter {m}: sum {} against {sum}",
                weights.iter().sum::<f32>()
            );
            assert!(
                close(weights.iter().cloned().fold(0.0, f32::max), max),
                "filter {m}: peak"
            );
        }
        for (m, want) in ROWS {
            let got = &fbank.banks[m].1;
            assert_eq!(got.len(), want.len(), "filter {m}");
            // Within a ten-thousandth of the filter's peak (its edges are near zero).
            let peak = want.iter().cloned().fold(0.0, f32::max);
            for (g, w) in got.iter().zip(want) {
                assert!((g - w).abs() <= 1e-4 * peak, "filter {m}: {g} against {w}");
            }
        }
    }

    #[test]
    fn sensevoice_keeps_kaldis_front_end() {
        let opts = FbankOptions::sensevoice();
        assert!(opts.remove_dc && !opts.librosa && opts.low_hz == 20.0);
    }
}
