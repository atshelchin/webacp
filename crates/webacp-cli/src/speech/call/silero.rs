//! Silero VAD v5 (MIT, github.com/snakers4/silero-vad), its 16 kHz branch,
//! written out by hand: no ONNX Runtime in webacp itself (DESIGN.md §18.2),
//! so a call listens even before the speech program starts. The weights
//! (`silero-16k.bin`, float16, 0.5 MB) are the model's own, exported once.
//!
//! One step takes 512 new samples at 16 kHz (32 ms) and the 64 before them:
//!   reflect-pad 64 → STFT (periodic Hann, 256, hop 128: 4 frames × 129
//!   magnitudes, by FFT) → 4 convolutions (129→128 →64 /2 →64 /2 →128, k 3,
//!   ReLU) → LSTM cell (128) → ReLU → 1×1 convolution → sigmoid: the chance
//!   the chunk is speech. ~0.4 M multiply-adds a step.

pub const RATE: u32 = 16_000;
pub const CHUNK: usize = 512;
const CONTEXT: usize = 64;
const N: usize = 256;
const BINS: usize = 129;
const FRAMES: usize = 4;
const HIDDEN: usize = 128;

static WEIGHTS: &[u8] = include_bytes!("../../../assets/silero-16k.bin");

/// The sizes, in the file's order: w0 b0 w1 b1 w2 b2 w3 b3 wih whh bias wout bout.
const SIZES: [usize; 13] = [
    128 * BINS * 3,
    128,
    64 * 128 * 3,
    64,
    64 * 64 * 3,
    64,
    128 * 64 * 3,
    128,
    4 * HIDDEN * HIDDEN,
    4 * HIDDEN * HIDDEN,
    4 * HIDDEN,
    HIDDEN,
    1,
];

fn half(h: u16) -> f32 {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = i32::from((h >> 10) & 0x1f);
    let frac = f32::from(h & 0x3ff);
    match exp {
        0 => sign * frac * 2f32.powi(-24),
        31 if frac != 0.0 => f32::NAN,
        31 => sign * f32::INFINITY,
        _ => sign * (1.0 + frac / 1024.0) * 2f32.powi(exp - 15),
    }
}

/// The weights file → float32 values, split by layer.
fn weights() -> Vec<Vec<f32>> {
    let bytes = WEIGHTS;
    assert_eq!(&bytes[0..4], b"SVAD", "not a Silero VAD weights file");
    let count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    assert_eq!(count, SIZES.iter().sum::<usize>());
    assert_eq!(bytes.len(), 8 + count * 2);
    let mut values = bytes[8..]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| half(u16::from_le_bytes([b[0], b[1]])));
    SIZES
        .iter()
        .map(|&n| values.by_ref().take(n).collect())
        .collect()
}

fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

/// One stream of audio through the model (it carries state from chunk to chunk).
struct Shared {
    w: Vec<Vec<f32>>,
    w3mid: Vec<f32>,
    window: [f32; N],
    cos: [f32; N / 2],
    sin: [f32; N / 2],
    rev: [usize; N],
}

fn shared() -> &'static Shared {
    static SHARED: std::sync::OnceLock<Shared> = std::sync::OnceLock::new();
    SHARED.get_or_init(|| {
        let w = weights();
        // enc3 sees one frame with zero padding around it: only its middle tap counts.
        let mut w3mid = vec![0.0; 128 * 64];
        for o in 0..128 {
            for c in 0..64 {
                w3mid[o * 64 + c] = w[6][(o * 64 + c) * 3 + 1];
            }
        }
        let mut window = [0.0; N];
        for (n, v) in window.iter_mut().enumerate() {
            *v = (0.5 - 0.5 * (2.0 * std::f64::consts::PI * n as f64 / N as f64).cos()) as f32;
        }
        let mut cos = [0.0; N / 2];
        let mut sin = [0.0; N / 2];
        for k in 0..N / 2 {
            let a = 2.0 * std::f64::consts::PI * k as f64 / N as f64;
            cos[k] = a.cos() as f32;
            sin[k] = -a.sin() as f32;
        }
        let mut rev = [0; N];
        for (i, r) in rev.iter_mut().enumerate() {
            *r = (i as u8).reverse_bits() as usize;
        }
        Shared {
            w,
            w3mid,
            window,
            cos,
            sin,
            rev,
        }
    })
}

pub struct Silero {
    s: &'static Shared,
    context: [f32; CONTEXT],
    h: [f32; HIDDEN],
    c: [f32; HIDDEN],
}

impl Silero {
    pub fn new() -> Silero {
        Silero {
            s: shared(),
            context: [0.0; CONTEXT],
            h: [0.0; HIDDEN],
            c: [0.0; HIDDEN],
        }
    }

    /// The next 512 samples at 16 kHz (−1…1) → the chance they are speech (0–1).
    pub fn process(&mut self, chunk: &[f32]) -> f32 {
        assert_eq!(chunk.len(), CHUNK);
        let mut x = [0.0f32; CONTEXT + CHUNK + 64];
        x[..CONTEXT].copy_from_slice(&self.context);
        x[CONTEXT..CONTEXT + CHUNK].copy_from_slice(chunk);
        let n = CONTEXT + CHUNK;
        for j in 0..64 {
            x[n + j] = x[n - 2 - j]; // reflect
        }
        self.context.copy_from_slice(&chunk[CHUNK - CONTEXT..]);
        let mag = self.stft(&x);
        let w = &self.s.w;
        let mut e0 = [0.0; 128 * FRAMES];
        conv(&mag, BINS, FRAMES, &w[0], &w[1], 128, 1, &mut e0, FRAMES);
        let mut e1 = [0.0; 64 * 2];
        conv(&e0, 128, FRAMES, &w[2], &w[3], 64, 2, &mut e1, 2);
        let mut e2 = [0.0; 64];
        conv(&e1, 64, 2, &w[4], &w[5], 64, 2, &mut e2, 1);
        let mut e3 = [0.0f32; 128];
        for (o, out) in e3.iter_mut().enumerate() {
            let row = &self.s.w3mid[o * 64..o * 64 + 64];
            let s = w[7][o] + row.iter().zip(&e2).map(|(a, b)| a * b).sum::<f32>();
            *out = s.max(0.0);
        }
        self.lstm(&e3)
    }

    /// 4 frames of |FFT| of the Hann-windowed signal: [bin][frame].
    fn stft(&self, x: &[f32]) -> [f32; BINS * FRAMES] {
        let s = self.s;
        let mut mag = [0.0; BINS * FRAMES];
        let mut re = [0.0f32; N];
        let mut im = [0.0f32; N];
        for t in 0..FRAMES {
            let start = t * 128;
            for i in 0..N {
                re[s.rev[i]] = x[start + i] * s.window[i];
                im[s.rev[i]] = 0.0;
            }
            let mut size = 2;
            while size <= N {
                let half = size >> 1;
                let step = N / size;
                for i in (0..N).step_by(size) {
                    for k in 0..half {
                        let tw = k * step;
                        let (a, b) = (i + k, i + k + half);
                        let tr = re[b] * s.cos[tw] - im[b] * s.sin[tw];
                        let ti = re[b] * s.sin[tw] + im[b] * s.cos[tw];
                        re[b] = re[a] - tr;
                        im[b] = im[a] - ti;
                        re[a] += tr;
                        im[a] += ti;
                    }
                }
                size <<= 1;
            }
            for f in 0..BINS {
                mag[f * FRAMES + t] = (re[f] * re[f] + im[f] * im[f]).sqrt();
            }
        }
        mag
    }

    fn lstm(&mut self, x: &[f32; HIDDEN]) -> f32 {
        let (wih, whh, bias) = (&self.s.w[8], &self.s.w[9], &self.s.w[10]);
        let mut g = [0.0f32; 4 * HIDDEN];
        for (r, gate) in g.iter_mut().enumerate() {
            let row = r * HIDDEN;
            let mut s = bias[r];
            for j in 0..HIDDEN {
                s += wih[row + j] * x[j] + whh[row + j] * self.h[j];
            }
            *gate = s;
        }
        let mut out = self.s.w[12][0];
        for j in 0..HIDDEN {
            let i = sigmoid(g[j]);
            let f = sigmoid(g[HIDDEN + j]);
            let cand = g[2 * HIDDEN + j].tanh();
            let o = sigmoid(g[3 * HIDDEN + j]);
            let cell = f * self.c[j] + i * cand;
            self.c[j] = cell;
            let h = o * cell.tanh();
            self.h[j] = h;
            if h > 0.0 {
                out += self.s.w[11][j] * h;
            }
        }
        sigmoid(out)
    }
}

/// A 1-D convolution, kernel 3, padding 1, then ReLU: input [cin][tin] →
/// output [cout][tout]. Weights [cout][cin][3].
#[allow(clippy::too_many_arguments)]
fn conv(
    input: &[f32],
    cin: usize,
    tin: usize,
    w: &[f32],
    b: &[f32],
    cout: usize,
    stride: usize,
    out: &mut [f32],
    tout: usize,
) {
    for o in 0..cout {
        for t in 0..tout {
            let mut s = b[o];
            let centre = t * stride;
            for c in 0..cin {
                let wi = (o * cin + c) * 3;
                let ii = c * tin;
                if centre >= 1 {
                    s += w[wi] * input[ii + centre - 1];
                }
                s += w[wi + 1] * input[ii + centre];
                if centre + 1 < tin {
                    s += w[wi + 2] * input[ii + centre + 1];
                }
            }
            out[o * tout + t] = s.max(0.0);
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A test signal both implementations make the same way: a voiced
    /// glide (harmonics of 120–220 Hz under a formant-like envelope), then
    /// hiss, then silence.
    pub fn signal() -> Vec<f32> {
        let mut out = Vec::with_capacity(48 * CHUNK);
        let mut seed: u32 = 1;
        for n in 0..48 * CHUNK {
            let t = n as f64 / f64::from(RATE);
            let v = if n < 24 * CHUNK {
                let f0 = 120.0 + 100.0 * (t / 0.768);
                let mut s = 0.0;
                for h in 1..=20 {
                    let f = f0 * f64::from(h);
                    let env = (-((f - 700.0) / 400.0).powi(2)).exp()
                        + 0.5 * (-((f - 1200.0) / 500.0).powi(2)).exp();
                    s += env * (2.0 * std::f64::consts::PI * f * t).sin();
                }
                0.2 * s
            } else if n < 36 * CHUNK {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                0.05 * (f64::from((seed >> 16) & 0x7fff) / 16384.0 - 1.0)
            } else {
                0.0
            };
            out.push(v as f32);
        }
        out
    }

    /// The page's implementation (genui `src/chat/vad/silero.ts`, checked
    /// against the ONNX model) on the same signal, every 4th chunk.
    const EXPECTED: [f32; 12] = include!("../../../assets/silero-expected.in");

    #[test]
    fn matches_the_reference() {
        let x = signal();
        let mut model = Silero::new();
        let got: Vec<f32> = x.chunks(CHUNK).map(|c| model.process(c)).collect();
        for (k, want) in EXPECTED.iter().enumerate() {
            let p = got[k * 4];
            assert!(
                (p - want).abs() < 2e-4,
                "chunk {}: {p} against {want}",
                k * 4
            );
        }
    }

    #[test]
    fn is_fast_enough() {
        let mut model = Silero::new();
        let chunk = vec![0.01f32; CHUNK];
        let t = std::time::Instant::now();
        for _ in 0..100 {
            model.process(&chunk);
        }
        // 100 chunks are 3.2 s of audio; even a debug build keeps up.
        assert!(t.elapsed().as_secs_f32() < 3.2, "{:?}", t.elapsed());
    }
}
