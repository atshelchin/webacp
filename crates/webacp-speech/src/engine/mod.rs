//! The engines: one module per model architecture, each implementing
//! [`Synthesizer`] or [`Recognizer`]. A catalog model names its engine
//! (`catalog.json`); [`open_tts`] and [`open_stt`] map the name to the
//! module. A new architecture is a new module and a line in each match.

use std::path::Path;
use std::sync::OnceLock;

use ort::environment::Environment;
use ort::session::{
    Session,
    builder::{AutoDevicePolicy, GraphOptimizationLevel},
};

use crate::catalog::Model;

mod canto;
mod moss;
mod moss_text;
mod parakeet;
mod pocket;
mod sensevoice;
mod supertonic;

pub type Result<T> = std::result::Result<T, String>;

pub trait Synthesizer: Send {
    /// The rate of the samples it gives.
    fn rate(&self) -> u32;
    /// Set deterministic per-batch seed offset for the active stream (`0` for Batch 0).
    fn set_take(&mut self, _take: u64) {}
    /// Say one sentence in `lang` with `voice` (a preset of the model).
    /// `out` gets the speech in successive chunks as it is made; when it
    /// returns false, stop.
    fn speak(
        &mut self,
        text: &str,
        lang: &str,
        voice: &str,
        out: &mut dyn FnMut(&[f32]) -> bool,
    ) -> Result<()>;
}

pub struct Transcript {
    pub text: String,
    /// The language heard, when the model tells.
    pub lang: Option<String>,
    /// What kind of sound it mostly was, when the model tells (SenseVoice: `Speech`, `BGM`
    /// for music, `Applause`, `Laughter`, `Cry`, `Sneeze`, `Breath`, `Cough`).
    pub sound: Option<String>,
}

pub trait Recognizer: Send {
    /// 16 kHz mono samples in −1..1. `lang`: a hint.
    fn transcribe(&mut self, samples: &[f32], lang: Option<&str>) -> Result<Transcript>;
}

pub fn open_tts(dir: &Path, model: &Model) -> Result<Box<dyn Synthesizer>> {
    match model.engine.as_str() {
        "supertonic" => Ok(Box::new(supertonic::Supertonic::open(dir, model)?)),
        "moss" => {
            let front = moss::Mandarin::open(dir, model)?;
            Ok(Box::new(moss::Moss::open(dir, model, Box::new(front))?))
        }
        "canto" => {
            let front = canto::Canto::open(dir)?;
            Ok(Box::new(moss::Moss::open(dir, model, Box::new(front))?))
        }
        "pocket" => Ok(Box::new(pocket::Pocket::open(dir, model)?)),
        other => Err(format!(
            "this speech program has no engine {other:?} (update webacp)"
        )),
    }
}

pub fn open_stt(dir: &Path, model: &Model) -> Result<Box<dyn Recognizer>> {
    match model.engine.as_str() {
        "sensevoice" => Ok(Box::new(sensevoice::SenseVoice::open(dir)?)),
        "parakeet" => Ok(Box::new(parakeet::Parakeet::open(dir)?)),
        other => Err(format!(
            "this speech program has no engine {other:?} (update webacp)"
        )),
    }
}

/// Threads for one model's inference: up to 4 (more does not help these
/// small models, and leaves the computer for everything else).
pub fn threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 4)
}

fn environment() -> Result<&'static Environment> {
    static ENV: OnceLock<std::result::Result<Environment, String>> = OnceLock::new();
    ENV.get_or_init(|| ort::init().with_name("webacp-speech").build().map_err(err))
        .as_ref()
        .map_err(Clone::clone)
}

/// Several sessions of one model, loaded at once (each load mostly waits on
/// its own optimization; together they take as long as the slowest).
pub(crate) fn sessions<const N: usize>(paths: [&Path; N]) -> Result<[Session; N]> {
    let loaded: Vec<Result<Session>> = std::thread::scope(|scope| {
        let handles: Vec<_> = paths
            .iter()
            .map(|p| scope.spawn(move || session(p)))
            .collect();
        handles
            .into_iter()
            .map(|h| {
                h.join()
                    .unwrap_or_else(|_| Err("loading a model failed".to_string()))
            })
            .collect()
    });
    let loaded = loaded.into_iter().collect::<Result<Vec<_>>>()?;
    loaded
        .try_into()
        .map_err(|_| "loading a model failed".to_string())
}

pub(crate) fn session(path: &Path) -> Result<Session> {
    let t0 = std::time::Instant::now();
    let r = session_(path);
    if std::env::var_os("WEBACP_SPEECH_DEBUG").is_some() {
        eprintln!("load {} {:.2}s", path.display(), t0.elapsed().as_secs_f32());
    }
    r
}

fn session_(path: &Path) -> Result<Session> {
    let fail = |e: ort::Error| format!("{}: {e}", path.display());
    Session::builder(environment()?)
        .map_err(fail)?
        // CPU only: ort would otherwise hand models to CoreML on macOS, which
        // compiles them for the Neural Engine on every load (seconds per model)
        // and runs these ones no faster.
        .with_auto_device(AutoDevicePolicy::PreferCPU)
        .map_err(|e| fail(e.into()))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| fail(e.into()))?
        .with_intra_threads(threads())
        .map_err(|e| fail(e.into()))?
        .commit_from_file(path)
        .map_err(fail)
}

pub(crate) fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A small seeded generator for sampling: splitmix64, with Box–Muller for
/// normal samples.
pub(crate) struct Rng(u64);

/// Where an engine's random numbers start for each sentence: a voice says
/// the same sentence the same way every time (a reply read again sounds as
/// it did, not as another take).
pub(crate) const SEED: u64 = 0x9E37_79B9_7F4A_7C15;

impl Rng {
    pub(crate) fn new(seed: u64) -> Rng {
        Rng(seed)
    }

    /// Uniform in [0, 1).
    pub(crate) fn uniform(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }

    pub(crate) fn normal(&mut self) -> f32 {
        let u = self.uniform().max(1e-10);
        let v = self.uniform();
        ((-2.0 * u.ln()).sqrt() * (2.0 * std::f64::consts::PI * v).cos()) as f32
    }
}
