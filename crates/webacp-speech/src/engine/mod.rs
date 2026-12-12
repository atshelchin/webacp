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

mod parakeet;
mod sensevoice;
mod supertonic;

pub type Result<T> = std::result::Result<T, String>;

pub trait Synthesizer: Send {
    /// The rate of the samples it gives.
    fn rate(&self) -> u32;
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
}

pub trait Recognizer: Send {
    /// 16 kHz mono samples in −1..1. `lang`: a hint.
    fn transcribe(&mut self, samples: &[f32], lang: Option<&str>) -> Result<Transcript>;
}

pub fn open_tts(dir: &Path, model: &Model) -> Result<Box<dyn Synthesizer>> {
    match model.engine.as_str() {
        "supertonic" => Ok(Box::new(supertonic::Supertonic::open(dir, model)?)),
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
