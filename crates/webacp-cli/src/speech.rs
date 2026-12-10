//! Speech on this computer, for pages that talk with the agent:
//!
//! - Text to speech (`_webacp/speak`): the computer's own voice, never an
//!   online service. In order: a command set in `config.toml` (`[speech]`,
//!   e.g. Kokoro or a Piper model of your choice), Piper with a model in
//!   `~/.local/share/piper`, the system voice (macOS `say`, Windows SAPI),
//!   then espeak-ng.
//! - Voice messages: the device transcribes them itself before the agent
//!   sees them ([`Stt`]), with a speech-to-text helper that stays loaded:
//!   mlx-whisper on Apple Silicon, else whisper.cpp, else faster-whisper.
//!   The audio block becomes the words ("[Voice message, transcribed on this
//!   computer: «…»]", with the file's path) and the page is told them
//!   (`_webacp/voice/transcript {text, language}`, sent just before the
//!   prompt goes to the agent). Without a helper, or if it fails, the agent
//!   gets the recording as a file with a note to transcribe it (installing
//!   whisper if it has none); see [`save_voice`].
//! - Speed: the helpers ([`Worker`]) are processes that load once and then
//!   answer a JSON line per request: the speech model (≈0.3 s per message
//!   instead of ≈3.5 s for a cold `mlx_whisper` run, and no agent tool
//!   calls), and on macOS the system synthesizer (≈0.1 s per sentence
//!   instead of ≈1.1 s for a `say` process). `_webacp/speech/warm` starts
//!   them ahead (a page entering a voice conversation).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use tokio::process::Command;

/// `[speech]` in `config.toml`.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct SpeechConfig {
    /// A text-to-speech command to use instead of the built-in choice.
    /// `{text}` in `args` becomes a file holding the text, `{out}` the WAV
    /// file it must write.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    /// The system voice to use (macOS `say -v`, a SAPI voice name, an
    /// espeak-ng voice); by default one that fits the text's language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<String>,
    /// `false` turns speech off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// Speech to text for voice messages: `"off"`, or the model to use
    /// (e.g. "mlx-community/whisper-large-v3-turbo"; default: a cached
    /// small model).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stt: Option<String>,
    /// Text-to-speech backend: `"auto"` (default), `"system"` (say / SAPI /
    /// Piper / espeak), or `"sherpa"` (sherpa-onnx, local models).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<String>,
    /// The sherpa-onnx text-to-speech model id (downloaded on first use).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tts_model: Option<String>,
    /// The sherpa-onnx speech-to-text model id (stage 2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stt_model: Option<String>,
    /// A language for choosing the sherpa model (`"zh"`, `"en"`, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// Speaker separation for speech to text (stage 3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diarization: Option<bool>,
    /// The enrolled main speaker's reference (stage 3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_speaker: Option<String>,
}

#[derive(Debug, Clone)]
pub enum Engine {
    Custom {
        command: PathBuf,
        args: Vec<String>,
    },
    Piper {
        command: PathBuf,
        model: PathBuf,
    },
    Say,
    Sapi,
    Espeak {
        command: PathBuf,
    },
    /// sherpa-onnx, through a resident Python helper: local models, downloaded
    /// on first use. `model` is a model id (see `crate::models`).
    Sherpa {
        model: String,
    },
}

/// Longest text spoken at once.
pub const MAX_SPEAK_CHARS: usize = 4000;
const SPEAK_TIMEOUT: Duration = Duration::from_secs(60);

/// Python to run sherpa-onnx helpers with, if this computer has one.
fn find_python(path: &std::ffi::OsStr) -> Option<PathBuf> {
    crate::agents::find_command("python3", path)
        .or_else(|| crate::agents::find_command("python", path))
}

/// Whether `python` can import `sherpa_onnx`.
fn sherpa_importable(python: &std::path::Path) -> bool {
    std::process::Command::new(python)
        .args(["-c", "import sherpa_onnx"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// A Python that can import sherpa_onnx: the system's if it already has it,
/// else webacp's own venv (built and filled on first use, so the person never
/// runs pip). Blocking (an install is slow); call it off the async runtime.
fn ensure_voice_python() -> Result<PathBuf, String> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    if let Some(py) = find_python(&path)
        && sherpa_importable(&py)
    {
        return Ok(py);
    }
    let venv = crate::home::Home::locate()
        .map_err(|e| e.to_string())?
        .data_dir()
        .join("voice-venv");
    let py = venv_python(&venv);
    if py.is_file() && sherpa_importable(&py) {
        return Ok(py);
    }
    let base = find_python(&path).ok_or("no python3 on this computer for local speech")?;
    build_voice_venv(&base, &venv)?;
    Ok(py)
}

/// A Python with sherpa_onnx, prepared once and kept: each message reuses it
/// instead of re-checking the environment.
fn voice_python() -> Result<PathBuf, String> {
    static CACHE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    if let Some(py) = CACHE.get() {
        return Ok(py.clone());
    }
    let py = ensure_voice_python()?;
    let _ = CACHE.set(py.clone());
    Ok(py)
}

fn venv_python(venv: &std::path::Path) -> PathBuf {
    if cfg!(windows) {
        venv.join("Scripts/python.exe")
    } else {
        venv.join("bin/python")
    }
}

/// Create webacp's speech venv (if needed) and install sherpa-onnx into it.
fn build_voice_venv(base: &std::path::Path, venv: &std::path::Path) -> Result<(), String> {
    let py = venv_python(venv);
    if !py.is_file() {
        tracing::info!("creating a Python environment for speech");
        let status = std::process::Command::new(base)
            .args(["-m", "venv"])
            .arg(venv)
            .status()
            .map_err(|e| format!("cannot run {}: {e}", base.display()))?;
        if !status.success() {
            return Err("could not create the speech environment (python3 -m venv)".into());
        }
    }
    tracing::info!("installing sherpa-onnx for speech (first run; one time)");
    let status = std::process::Command::new(&py)
        .args([
            "-m",
            "pip",
            "install",
            "--upgrade",
            "--quiet",
            "sherpa-onnx",
            "numpy",
        ])
        .status()
        .map_err(|e| format!("cannot run pip: {e}"))?;
    if !status.success() {
        return Err("could not install sherpa-onnx (check the network)".into());
    }
    Ok(())
}

/// The default sherpa-onnx TTS model: an English Piper voice, small and clear.
fn default_tts_model(_language: Option<&str>) -> String {
    // MeloTTS: one model that speaks both Chinese and English (and mixed text).
    "vits-melo-tts-zh_en".to_string()
}

/// The voice for plain English: VITS on LJSpeech (American, lexicon-based, so
/// it needs no espeak frontend). Kokoro, Piper and Matcha sound better but
/// need espeak, which sherpa-onnx's wheels no longer phonemize with.
const ENGLISH_TTS_MODEL: &str = "vits-ljs";

/// The default sherpa-onnx speech-to-text model: SenseVoice (Chinese, English,
/// Japanese, Korean, Cantonese; fast, and it reports the language).
fn default_stt_model() -> String {
    "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17".to_string()
}

/// Speak through the resident sherpa-onnx helper (a 16-bit WAV). The model is
/// downloaded on first use.
async fn speak_sherpa(
    model: &str,
    text: &str,
    voice: Option<&str>,
) -> Result<(&'static str, Vec<u8>), String> {
    let python = tokio::task::spawn_blocking(voice_python)
        .await
        .map_err(|e| e.to_string())??;
    let id = tts_model_for(model, text);
    let dir = tokio::task::spawn_blocking(move || crate::models::ensure(&id))
        .await
        .map_err(|e| e.to_string())??;
    let out = scratch_dir("speak")?.join(format!("sherpa-{}-{}.wav", std::process::id(), unique()));
    let request = json!({ "text": text, "voice": voice, "out": out.to_string_lossy() });
    sherpa_tts_worker(&tts_model_for(model, text), python, dir)
        .ask(&request, Duration::from_secs(600), SPEAK_TIMEOUT)
        .await?;
    let audio = std::fs::read(&out).map_err(|e| format!("sherpa-onnx wrote no audio: {e}"))?;
    let _ = std::fs::remove_file(&out);
    Ok(("audio/wav", audio))
}

/// The American voice for plain Latin text (a person learning English should
/// hear English, not accented English); any other text goes to the configured
/// model, which speaks Chinese and mixed text. A model the person named is
/// kept whatever the text.
fn tts_model_for(configured: &str, text: &str) -> String {
    if configured != default_tts_model(None) {
        return configured.to_string();
    }
    let latin = text.chars().filter(|c| c.is_ascii_alphabetic()).count();
    let other = text
        .chars()
        .filter(|c| c.is_alphabetic() && !c.is_ascii_alphabetic())
        .count();
    if latin > 0 && other == 0 {
        ENGLISH_TTS_MODEL.to_string()
    } else {
        configured.to_string()
    }
}

/// One resident sherpa-onnx TTS helper per model for this process (each loads
/// its model once).
fn sherpa_tts_worker(model: &str, python: PathBuf, model_dir: PathBuf) -> Arc<Worker> {
    static ZH: std::sync::OnceLock<Arc<Worker>> = std::sync::OnceLock::new();
    static EN: std::sync::OnceLock<Arc<Worker>> = std::sync::OnceLock::new();
    let slot = if model == ENGLISH_TTS_MODEL { &EN } else { &ZH };
    slot.get_or_init(|| {
        Worker::new(
            "the sherpa voice",
            python,
            vec![
                "-c".into(),
                SHERPA_TTS_WORKER.into(),
                model_dir.to_string_lossy().into_owned(),
            ],
            None,
        )
    })
    .clone()
}

/// One resident sherpa-onnx STT helper (SenseVoice, plus diarization if asked).
fn sherpa_stt_worker(
    python: PathBuf,
    model_dir: PathBuf,
    diarization: Option<Diarization>,
) -> Arc<Worker> {
    static WORKER: std::sync::OnceLock<Arc<Worker>> = std::sync::OnceLock::new();
    WORKER
        .get_or_init(|| {
            let mut args = vec![
                "-c".into(),
                SHERPA_STT_WORKER.into(),
                model_dir.to_string_lossy().into_owned(),
            ];
            if let Some(d) = &diarization {
                args.push(d.seg_dir.to_string_lossy().into_owned());
                args.push(d.emb_model.to_string_lossy().into_owned());
                args.push(
                    d.main_speaker
                        .as_ref()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                );
            }
            Worker::new("the speech model", python, args, None)
        })
        .clone()
}

/// The resident helper: load a VITS/Piper model once, then write each request's
/// text as a 16-bit mono WAV at `out`. stdout is kept for the protocol.
const SHERPA_TTS_WORKER: &str = r#"
import sys, json, wave, os, array
prot = sys.stdout
sys.stdout = sys.stderr
def send(o):
    prot.write(json.dumps(o) + chr(10)); prot.flush()
import sherpa_onnx
d = sys.argv[1]
onnx = os.path.join(d, "model.onnx")
if not os.path.exists(onnx):
    onnx = os.path.join(d, next(f for f in os.listdir(d) if f.endswith(".onnx")))
lexicon = os.path.join(d, "lexicon.txt")
_dict = os.path.join(d, "dict")
vits = sherpa_onnx.OfflineTtsVitsModelConfig(
    model=onnx, tokens=os.path.join(d, "tokens.txt"),
    data_dir=os.path.join(d, "espeak-ng-data") if os.path.isdir(os.path.join(d, "espeak-ng-data")) else "",
    lexicon=lexicon if os.path.exists(lexicon) else "",
    dict_dir=_dict if os.path.isdir(_dict) else "")
tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(vits=vits, num_threads=min(os.cpu_count() or 4, 8))))
send({"ready": True})
for line in sys.stdin:
    try:
        req = json.loads(line)
        a = tts.generate(req["text"], sid=int(req.get("voice") or 0))
        with wave.open(req["out"], "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(a.sample_rate)
            w.writeframes(array.array("h", [int(max(-1.0, min(1.0, s)) * 32767) for s in a.samples]).tobytes())
        send({"ok": True})
    except Exception as e:
        # One bad line must not kill the helper: report it and keep serving.
        send({"error": str(e)})
"#;

/// The resident SenseVoice helper: loads once, then turns each `{"path"}` line
/// into `{"text","language"}`. stdout is kept for the protocol.
const SHERPA_STT_WORKER: &str = r#"
import sys, json, os, re, wave
import numpy as np
prot = sys.stdout
sys.stdout = sys.stderr
def send(o):
    prot.write(json.dumps(o, ensure_ascii=False) + chr(10)); prot.flush()
import sherpa_onnx
def load(path):
    with wave.open(path, "rb") as w:
        return w.getframerate(), np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
d = sys.argv[1]
onnx = os.path.join(d, "model.int8.onnx")
if not os.path.exists(onnx):
    onnx = os.path.join(d, "model.onnx")
if not os.path.exists(onnx):
    onnx = next(os.path.join(d, f) for f in os.listdir(d) if f.endswith(".onnx"))
rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(model=onnx, tokens=os.path.join(d, "tokens.txt"), num_threads=min(os.cpu_count() or 4, 8), use_itn=True)
tag = re.compile(r"<[|][^|]*[|]>")
def recognize(sr, x):
    s = rec.create_stream(); s.accept_waveform(sr, x); rec.decode_stream(s); r = s.result
    raw = getattr(r, "lang", None) or ""
    m = re.search(r"<[|]([^|]*)[|]>", raw)
    return tag.sub("", r.text).strip(), ((m.group(1) if m else raw.strip()) or None)
diar = None; ext = None; ref = None
if len(sys.argv) >= 4:
    seg_dir, emb_model = sys.argv[2], sys.argv[3]
    seg = os.path.join(seg_dir, "model.int8.onnx")
    if not os.path.exists(seg):
        seg = next(os.path.join(seg_dir, f) for f in os.listdir(seg_dir) if f.endswith(".onnx"))
    cfg = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=seg)),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=emb_model),
        clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=0.5),
        min_duration_on=0.3, min_duration_off=0.5)
    diar = sherpa_onnx.OfflineSpeakerDiarization(cfg)
    ext = sherpa_onnx.SpeakerEmbeddingExtractor(sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=emb_model))
    main_wav = sys.argv[4] if len(sys.argv) > 4 else ""
    if main_wav:
        sref, xref = load(main_wav)
        st = ext.create_stream(); st.accept_waveform(sref, xref)
        if ext.is_ready(st):
            e = np.array(ext.compute(st)); ref = e / (np.linalg.norm(e) + 1e-9)
def embed(sr, x):
    st = ext.create_stream(); st.accept_waveform(sr, x)
    if not ext.is_ready(st):
        return None
    e = np.array(ext.compute(st)); return e / (np.linalg.norm(e) + 1e-9)
def diarize(sr, x):
    segs = diar.process(x).sort_by_start_time()
    dur = {}; vec = {}
    for s in segs:
        dur[s.speaker] = dur.get(s.speaker, 0.0) + (s.end - s.start)
        if s.speaker not in vec:
            e = embed(sr, x[int(s.start * sr):int(s.end * sr)])
            if e is not None:
                vec[s.speaker] = e
    if not dur:
        return None
    if ref is not None and vec:
        main = max(vec, key=lambda sp: float(np.dot(ref, vec[sp])))
    else:
        main = max(dur, key=dur.get)
    pieces = []; out = []; lang = None
    for s in segs:
        is_main = s.speaker == main
        t, l = recognize(sr, x[int(s.start * sr):int(s.end * sr)]) if is_main else ("", None)
        if is_main and t:
            pieces.append(t)
            lang = lang or l
        out.append({"start": round(float(s.start), 2), "end": round(float(s.end), 2), "speaker": int(s.speaker), "text": t, "main": is_main})
    return main, out, pieces, lang
send({"ready": True})
for line in sys.stdin:
    try:
        path = json.loads(line)["path"]
        sr, x = load(path)
        if diar is None:
            t, lang = recognize(sr, x)
            send({"text": t, "language": lang})
        else:
            got = diarize(sr, x)
            if not got:
                t, lang = recognize(sr, x)
                send({"text": t, "language": lang})
            else:
                main, out, pieces, lang = got
                send({"text": " ".join(pieces), "language": lang, "speaker": int(main), "segments": out})
    except Exception as e:
        send({"error": str(e)})
"#;

impl Engine {
    /// What to tell the page.
    pub fn name(&self) -> String {
        match self {
            Engine::Custom { command, .. } => command
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "custom".into()),
            Engine::Piper { .. } => "piper".into(),
            Engine::Say => "say".into(),
            Engine::Sapi => "sapi".into(),
            Engine::Espeak { .. } => "espeak-ng".into(),
            Engine::Sherpa { .. } => "sherpa-onnx".into(),
        }
    }

    /// The engine this computer has, if any.
    pub fn detect(config: &SpeechConfig, path: &std::ffi::OsStr) -> Option<Engine> {
        if config.enabled == Some(false) {
            return None;
        }
        if let Some(command) = &config.command {
            return match crate::agents::find_command(command, path) {
                Some(command) => Some(Engine::Custom {
                    command,
                    args: config.args.clone(),
                }),
                None => {
                    tracing::warn!(command, "the speech command in config.toml was not found");
                    None
                }
            };
        }
        // sherpa-onnx comes before Piper and the system voices: local models,
        // downloaded on first use, through a resident Python helper.
        let engine_setting = config.engine.as_deref().unwrap_or("auto");
        if engine_setting != "system" {
            let model = config
                .tts_model
                .clone()
                .unwrap_or_else(|| default_tts_model(config.language.as_deref()));
            if crate::models::known(&model) {
                // Optimistic: webacp builds its own Python env for sherpa on
                // first use, so only a missing python3 keeps it off.
                if find_python(path).is_some() {
                    return Some(Engine::Sherpa { model });
                }
                if engine_setting == "sherpa" {
                    tracing::warn!(
                        "[speech] engine = \"sherpa\" but python3 was not found; falling back"
                    );
                }
            }
        }
        if let Some(command) = crate::agents::find_command("piper", path)
            && let Some(model) = piper_model()
        {
            return Some(Engine::Piper { command, model });
        }
        if cfg!(target_os = "macos") {
            return Some(Engine::Say);
        }
        if cfg!(windows) {
            return Some(Engine::Sapi);
        }
        crate::agents::find_command("espeak-ng", path).map(|command| Engine::Espeak { command })
    }

    /// `text` spoken: (MIME type, audio). The system voices go through a
    /// resident synthesizer when they can; a process per text otherwise.
    pub async fn speak(
        &self,
        text: &str,
        voice: Option<&str>,
    ) -> Result<(&'static str, Vec<u8>), String> {
        if let Engine::Sherpa { model } = self {
            match speak_sherpa(model, text, voice).await {
                Ok(audio) => return Ok(audio),
                Err(error) => {
                    // Never leave the person in silence: fall back to the system voice.
                    tracing::warn!("sherpa-onnx speech failed ({error}); using the system voice");
                    if cfg!(target_os = "macos") {
                        return Engine::Say.speak_once(text, voice).await;
                    }
                    if cfg!(windows) {
                        return Engine::Sapi.speak_once(text, voice).await;
                    }
                    if let Some(command) = crate::agents::find_command(
                        "espeak-ng",
                        &std::env::var_os("PATH").unwrap_or_default(),
                    ) {
                        return Engine::Espeak { command }.speak_once(text, voice).await;
                    }
                    return Err(error);
                }
            }
        }
        if matches!(self, Engine::Say | Engine::Sapi)
            && let Some(worker) = synthesizer()
        {
            match speak_resident(worker, text, voice).await {
                Ok(audio) => return Ok(audio),
                Err(error) => tracing::warn!("resident speech failed, using a process: {error}"),
            }
        }
        self.speak_once(text, voice).await
    }

    async fn speak_once(
        &self,
        text: &str,
        voice: Option<&str>,
    ) -> Result<(&'static str, Vec<u8>), String> {
        let dir = scratch_dir("speak")?;
        let stamp = format!("{}-{}", std::process::id(), unique());
        let text_file = dir.join(format!("{stamp}.txt"));
        std::fs::write(&text_file, text).map_err(|e| format!("cannot write the text: {e}"))?;
        let (mime, out) = match self {
            Engine::Say => ("audio/mp4", dir.join(format!("{stamp}.m4a"))),
            _ => ("audio/wav", dir.join(format!("{stamp}.wav"))),
        };
        let mut command = match self {
            Engine::Custom { command, args } => {
                let mut c = Command::new(command);
                c.args(args.iter().map(|a| {
                    a.replace("{text}", &text_file.to_string_lossy())
                        .replace("{out}", &out.to_string_lossy())
                }));
                c
            }
            Engine::Piper { command, model } => {
                let mut c = Command::new(command);
                c.arg("--model").arg(model).arg("--output_file").arg(&out);
                c.stdin(std::fs::File::open(&text_file).map_err(|e| e.to_string())?);
                c
            }
            Engine::Say => {
                let mut c = Command::new("say");
                if let Some(voice) = voice.map(str::to_owned).or_else(|| say_voice(text)) {
                    c.arg("-v").arg(voice);
                }
                c.args(["--file-format=m4af", "--data-format=aac", "-o"])
                    .arg(&out)
                    .arg("-f")
                    .arg(&text_file);
                c
            }
            Engine::Sapi => {
                // The text and the paths travel as environment variables, so
                // nothing in them is read as PowerShell.
                let mut c = Command::new("powershell");
                c.args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Add-Type -AssemblyName System.Speech; \
                     $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; \
                     if ($env:WEBACP_VOICE) { $s.SelectVoice($env:WEBACP_VOICE) }; \
                     $s.SetOutputToWaveFile($env:WEBACP_OUT); \
                     $s.Speak([IO.File]::ReadAllText($env:WEBACP_TEXT)); $s.Dispose()",
                ]);
                c.env("WEBACP_OUT", &out).env("WEBACP_TEXT", &text_file);
                if let Some(voice) = voice {
                    c.env("WEBACP_VOICE", voice);
                }
                c
            }
            Engine::Espeak { command } => {
                let mut c = Command::new(command);
                if let Some(voice) = voice.map(str::to_owned).or_else(|| espeak_voice(text)) {
                    c.arg("-v").arg(voice);
                }
                c.arg("-w").arg(&out).arg("-f").arg(&text_file);
                c
            }
            Engine::Sherpa { .. } => return Err("sherpa speaks through its resident helper".into()),
        };
        command
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let outcome = tokio::time::timeout(SPEAK_TIMEOUT, command.output()).await;
        let _ = std::fs::remove_file(&text_file);
        let result = match outcome {
            Err(_) => Err("speech took longer than a minute".to_string()),
            Ok(Err(e)) => Err(format!("cannot run {}: {e}", self.name())),
            Ok(Ok(output)) if !output.status.success() => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                Err(format!(
                    "{} failed: {}",
                    self.name(),
                    stderr.lines().last().unwrap_or("no message")
                ))
            }
            Ok(Ok(_)) => std::fs::read(&out)
                .map(|audio| (mime, audio))
                .map_err(|e| format!("{} wrote no audio: {e}", self.name())),
        };
        let _ = std::fs::remove_file(&out);
        result
    }
}

// ---- Resident helpers ---------------------------------------------------------

use std::sync::Arc;
use std::time::Instant;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};

/// How long a helper may take to load (a model's first download included).
const LOAD_TIMEOUT: Duration = Duration::from_secs(600);
/// After a failed start, wait this long before trying again.
const RETRY_AFTER: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
enum WorkerState {
    Off,
    Starting,
    Ready,
    Failed(String, Instant),
}

struct WorkerIo {
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}

/// A helper process that loads once (a speech model, a synthesizer) and then
/// answers one JSON line per request line. Its first line says it is ready
/// (`{"ready":true}`) or why not (`{"error":…}`). Started on first use (or
/// warmed ahead), started again if it dies, one request at a time.
pub struct Worker {
    name: &'static str,
    program: PathBuf,
    args: Vec<String>,
    /// A script the helper runs, (re)written before each start.
    script: Option<(&'static str, &'static str)>,
    io: tokio::sync::Mutex<Option<WorkerIo>>,
    state: tokio::sync::watch::Sender<WorkerState>,
}

impl Worker {
    fn new(
        name: &'static str,
        program: PathBuf,
        args: Vec<String>,
        script: Option<(&'static str, &'static str)>,
    ) -> Arc<Worker> {
        Arc::new(Worker {
            name,
            program,
            args,
            script,
            io: tokio::sync::Mutex::new(None),
            state: tokio::sync::watch::channel(WorkerState::Off).0,
        })
    }

    /// Start it in the background, unless it runs, is starting, or failed
    /// moments ago.
    fn warm(self: &Arc<Self>) {
        let mut start = false;
        self.state.send_if_modified(|state| {
            let again = match state {
                WorkerState::Off => true,
                WorkerState::Failed(_, at) => at.elapsed() > RETRY_AFTER,
                _ => false,
            };
            if again {
                *state = WorkerState::Starting;
                start = true;
            }
            again
        });
        if !start {
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            let began = Instant::now();
            match me.start().await {
                Ok(io) => {
                    *me.io.lock().await = Some(io);
                    tracing::info!(
                        helper = me.name,
                        ms = began.elapsed().as_millis() as u64,
                        "speech helper ready"
                    );
                    me.state.send_replace(WorkerState::Ready);
                }
                Err(error) => {
                    tracing::warn!(helper = me.name, "speech helper did not start: {error}");
                    me.state
                        .send_replace(WorkerState::Failed(error, Instant::now()));
                }
            }
        });
    }

    async fn start(&self) -> Result<WorkerIo, String> {
        let mut args = self.args.clone();
        if let Some((file, body)) = self.script {
            let path = scratch_dir("helpers")?.join(file);
            std::fs::write(&path, body)
                .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
            args.push(path.to_string_lossy().into_owned());
        }
        let mut child = Command::new(&self.program)
            .args(&args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            // Helper errors go to webacp's own stderr (its log), so a speech
            // failure says why instead of only "stopped".
            .stderr(std::process::Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("cannot run {}: {e}", self.program.display()))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let mut lines = BufReader::new(child.stdout.take().ok_or("no stdout")?).lines();
        let first = match tokio::time::timeout(LOAD_TIMEOUT, lines.next_line()).await {
            Err(_) => return Err("it took too long to load".into()),
            Ok(Err(e)) => return Err(e.to_string()),
            Ok(Ok(None)) => return Err("it exited while loading".into()),
            Ok(Ok(Some(line))) => line,
        };
        let first: Value = serde_json::from_str(&first).unwrap_or(json!({ "error": first }));
        if first["ready"] != json!(true) {
            return Err(first["error"]
                .as_str()
                .unwrap_or("it did not say it is ready")
                .to_string());
        }
        Ok(WorkerIo {
            child,
            stdin,
            lines,
        })
    }

    /// One request. Waits up to `wait_ready` for the helper to be ready (it
    /// keeps loading after that, for next time).
    async fn ask(
        self: &Arc<Self>,
        request: &Value,
        wait_ready: Duration,
        answer_within: Duration,
    ) -> Result<Value, String> {
        self.warm();
        let mut rx = self.state.subscribe();
        let state = match tokio::time::timeout(
            wait_ready,
            rx.wait_for(|s| matches!(s, WorkerState::Ready | WorkerState::Failed(..))),
        )
        .await
        {
            Err(_) => return Err(format!("{} is still loading", self.name)),
            Ok(Err(_)) => return Err("closed".into()),
            Ok(Ok(state)) => state.clone(),
        };
        if let WorkerState::Failed(error, _) = state {
            return Err(error);
        }
        let mut guard = self.io.lock().await;
        let Some(io) = guard.as_mut() else {
            self.state.send_replace(WorkerState::Off);
            return Err(format!("{} is not running", self.name));
        };
        let line = format!("{request}\n");
        let exchange = async {
            io.stdin.write_all(line.as_bytes()).await?;
            io.stdin.flush().await?;
            io.lines.next_line().await
        };
        let answer = match tokio::time::timeout(answer_within, exchange).await {
            Ok(Ok(Some(answer))) => answer,
            failure => {
                // Dead, stuck or confused: start afresh next time.
                if let Some(mut io) = guard.take() {
                    let _ = io.child.start_kill();
                }
                self.state.send_replace(WorkerState::Off);
                return Err(match failure {
                    Err(_) => format!("{} took too long", self.name),
                    Ok(Err(e)) => e.to_string(),
                    _ => format!("{} stopped", self.name),
                });
            }
        };
        let answer: Value = serde_json::from_str(&answer)
            .map_err(|_| format!("{} said something odd", self.name))?;
        match answer.get("error").and_then(Value::as_str) {
            Some(error) => Err(error.to_string()),
            None => Ok(answer),
        }
    }
}

// ---- Resident synthesizer (macOS, Windows) -------------------------------------

/// The macOS synthesizer, resident: NSSpeechSynthesizer through JavaScript
/// for Automation (always there; no compiler needed). One synthesizer per
/// voice, kept. Writes AIFF.
const MAC_SYNTH: &str = r#"ObjC.import('AppKit'); ObjC.import('Foundation');
const input = $.NSFileHandle.fileHandleWithStandardInput, output = $.NSFileHandle.fileHandleWithStandardOutput;
function send(o) { output.writeData($.NSString.alloc.initWithUTF8String(JSON.stringify(o) + '\n').dataUsingEncoding($.NSUTF8StringEncoding)); }
const voices = ObjC.deepUnwrap($.NSSpeechSynthesizer.availableVoices).map(id => {
  const a = ObjC.deepUnwrap($.NSSpeechSynthesizer.attributesForVoice(id)) || {};
  return { id, name: a.VoiceName || '', locale: a.VoiceLocaleIdentifier || '' };
});
const preferred = { zh: ['Tingting', 'Meijia', 'Sinji'], ja: ['Kyoko', 'Otoya'], ko: ['Yuna'] };
const locales = { zh: 'zh_CN', ja: 'ja_JP', ko: 'ko_KR' };
function pick(lang, name) {
  if (name) { const v = voices.find(v => v.name === name || v.name.startsWith(name + ' (')); if (v) return v.id; }
  if (!lang || !locales[lang]) return '';
  for (const p of preferred[lang]) { const v = voices.find(v => v.name === p && v.locale.startsWith(lang)); if (v) return v.id; }
  const v = voices.find(v => v.locale === locales[lang]) || voices.find(v => v.locale.startsWith(lang));
  return v ? v.id : '';
}
const synths = {};
function synth(id) { if (!synths[id]) synths[id] = id ? $.NSSpeechSynthesizer.alloc.initWithVoice(id) : $.NSSpeechSynthesizer.alloc.init; return synths[id]; }
function handle(line) {
  try {
    const r = JSON.parse(line);
    const s = synth(pick(r.lang, r.voice));
    if (!s.startSpeakingStringToURL(r.text, $.NSURL.fileURLWithPath(r.out))) throw new Error('the synthesizer refused');
    const began = Date.now();
    while (s.isSpeaking && Date.now() - began < 30000) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.005));
    send({ ok: true });
  } catch (e) { send({ error: String(e) }); }
}
synth(''); send({ ready: true });
let buffer = '';
while (true) {
  const data = input.availableData;
  if (data.length == 0) break;
  buffer += $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
  let i;
  while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line.trim()) handle(line); }
}
"#;

/// The Windows synthesizer, resident: System.Speech in one PowerShell.
/// Writes WAV.
const WIN_SYNTH: &str = r#"Add-Type -AssemblyName System.Speech
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$cultures = @{ zh = 'zh-CN'; ja = 'ja-JP'; ko = 'ko-KR' }
[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $r = $line | ConvertFrom-Json
    if ($r.voice) { $s.SelectVoice($r.voice) }
    elseif ($r.lang -and $cultures[$r.lang]) { try { $s.SelectVoiceByHints('NotSet', 'NotSet', 0, [Globalization.CultureInfo]::new($cultures[$r.lang])) } catch {} }
    $s.SetOutputToWaveFile($r.out); $s.Speak([string]$r.text); $s.SetOutputToNull()
    [Console]::Out.WriteLine('{"ok":true}')
  } catch { [Console]::Out.WriteLine((@{ error = $_.Exception.Message } | ConvertTo-Json -Compress)) }
  [Console]::Out.Flush()
}
"#;

/// The resident system synthesizer of this platform, if it has one.
fn synthesizer() -> Option<&'static Arc<Worker>> {
    static WORKER: OnceLock<Option<Arc<Worker>>> = OnceLock::new();
    WORKER
        .get_or_init(|| {
            if cfg!(target_os = "macos") {
                Some(Worker::new(
                    "the macOS synthesizer",
                    "osascript".into(),
                    vec!["-l".into(), "JavaScript".into()],
                    Some(("synth.js", MAC_SYNTH)),
                ))
            } else if cfg!(windows) {
                let args = [
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                ]
                .map(String::from)
                .to_vec();
                Some(Worker::new(
                    "the Windows synthesizer",
                    "powershell".into(),
                    args,
                    Some(("synth.ps1", WIN_SYNTH)),
                ))
            } else {
                None
            }
        })
        .as_ref()
}

/// Start the system synthesizer ahead, with the voice for `lang` ("zh",
/// "ja", "ko", or none for the default) loaded: a voice's first use takes
/// ~0.6 s.
pub fn warm_synthesizer(lang: Option<String>) {
    let Some(worker) = synthesizer() else { return };
    worker.warm();
    tokio::spawn(async move {
        let Ok(dir) = scratch_dir("speak") else {
            return;
        };
        let out = dir.join(format!(
            "warm-{}.{}",
            unique(),
            if cfg!(target_os = "macos") {
                "aiff"
            } else {
                "wav"
            }
        ));
        let request = json!({ "text": ".", "lang": lang, "voice": null, "out": out });
        if let Err(error) = worker
            .ask(&request, LOAD_TIMEOUT, Duration::from_secs(30))
            .await
        {
            tracing::debug!("warming the synthesizer: {error}");
        }
        let _ = std::fs::remove_file(&out);
    });
}

async fn speak_resident(
    worker: &Arc<Worker>,
    text: &str,
    voice: Option<&str>,
) -> Result<(&'static str, Vec<u8>), String> {
    let dir = scratch_dir("speak")?;
    let stamp = format!("{}-{}", std::process::id(), unique());
    let mac = cfg!(target_os = "macos");
    let raw = dir.join(format!("{stamp}.{}", if mac { "aiff" } else { "wav" }));
    let request =
        json!({ "text": text, "lang": script_language(text), "voice": voice, "out": raw });
    let result = async {
        worker
            .ask(&request, Duration::from_secs(5), Duration::from_secs(30))
            .await?;
        if !mac {
            return std::fs::read(&raw)
                .map(|audio| ("audio/wav", audio))
                .map_err(|e| e.to_string());
        }
        // AIFF is big and Chrome cannot play it: AAC (~30 ms, a sixth of the size).
        let m4a = raw.with_extension("m4a");
        let status = Command::new("afconvert")
            .args(["-f", "m4af", "-d", "aac", "-b", "48000"])
            .arg(&raw)
            .arg(&m4a)
            .status()
            .await
            .map_err(|e| format!("cannot run afconvert: {e}"))?;
        let audio = if status.success() {
            std::fs::read(&m4a).map_err(|e| e.to_string())
        } else {
            Err("afconvert failed".into())
        };
        let _ = std::fs::remove_file(&m4a);
        audio.map(|audio| ("audio/mp4", audio))
    }
    .await;
    let _ = std::fs::remove_file(&raw);
    result
}

// ---- Speech to text ---------------------------------------------------------------

/// One stretch of a voice message that one person spoke (speaker diarization).
pub struct SpeakerSegment {
    pub start: f64,
    pub end: f64,
    pub speaker: i32,
    /// The words, for the main speaker's segments.
    pub text: String,
    /// Whether this is the main speaker, the person.
    pub main: bool,
}

/// The words of a voice message.
#[derive(Default)]
pub struct Transcript {
    pub text: String,
    pub language: Option<String>,
    /// The main speaker's id, when diarization ran.
    pub speaker: Option<i32>,
    /// Each stretch and who spoke it, when diarization ran.
    pub segments: Vec<SpeakerSegment>,
}

#[derive(Debug, Clone)]
enum SttEngine {
    /// A resident Python helper: `mlx` (mlx-whisper) or `faster` (faster-whisper).
    Python {
        python: PathBuf,
        backend: &'static str,
        model: String,
    },
    /// whisper.cpp's `whisper-cli`, a process per message (it loads fast).
    WhisperCpp { cli: PathBuf, model: PathBuf },
    /// sherpa-onnx (SenseVoice) through a resident Python helper, local model.
    Sherpa {
        model_dir: PathBuf,
        diarization: Option<Diarization>,
    },
}

/// Speaker separation for a sherpa STT: the segmentation and embedding models,
/// and the person's own voice to pick them out (else whoever speaks most).
#[derive(Debug, Clone)]
struct Diarization {
    seg_dir: PathBuf,
    emb_model: PathBuf,
    main_speaker: Option<PathBuf>,
}

/// The resident speech-to-text worker (a Python helper that loads the model
/// once). Reads `{"path": …}` lines, answers `{"text", "language"}`.
const STT_WORKER: &str = r#"import json, sys
out = sys.stdout
sys.stdout = sys.stderr  # libraries' chatter stays off the answers
def send(o):
    out.write(json.dumps(o, ensure_ascii=False) + "\n"); out.flush()
backend, model = sys.argv[1], sys.argv[2]
# Whisper writes Chinese in traditional characters unless told otherwise.
ZH = "以下是普通话的句子。"
try:
    if backend == "mlx":
        import mlx_whisper, numpy as np
        import mlx.core as mx
        from mlx_whisper import audio
        def run(path, language=None, prompt=None):
            r = mlx_whisper.transcribe(path, path_or_hf_repo=model, language=language, initial_prompt=prompt)
            return r["text"].strip(), r.get("language")
        def detect(samples):
            # The language first (one encoder pass, ~0.14 s), so Chinese needs
            # one transcription, not two.
            from mlx_whisper.transcribe import ModelHolder
            m = ModelHolder.get_model(model, mx.float16)
            mel = audio.log_mel_spectrogram(samples, n_mels=m.dims.n_mels, padding=audio.N_SAMPLES)
            _, probs = m.detect_language(audio.pad_or_trim(mel, audio.N_FRAMES, axis=-2).astype(mx.float16))
            return max(probs, key=probs.get)
        def fast(path):
            samples = audio.load_audio(path)
            language = detect(samples)
            return run(samples, language, ZH if language == "zh" else None)[0], language
        mlx_whisper.transcribe(np.zeros(16000, dtype=np.float32), path_or_hf_repo=model)  # load it now
    else:
        from faster_whisper import WhisperModel
        m = WhisperModel(model, compute_type="int8")
        def run(path, language=None, prompt=None):
            segments, info = m.transcribe(path, language=language, initial_prompt=prompt, beam_size=1)
            return "".join(s.text for s in segments).strip(), info.language
except Exception as e:
    send({"error": f"cannot load {backend} {model}: {e}"}); sys.exit(1)
send({"ready": True})
for line in sys.stdin:
    try:
        path = json.loads(line)["path"]
        try:
            text, language = fast(path)  # mlx: detect, then one pass
        except Exception:
            text, language = run(path)
            if language == "zh":
                text = run(path, "zh", ZH)[0]
        send({"text": text, "language": language})
    except Exception as e:
        send({"error": str(e)})
"#;

/// Speech to text on this computer, for voice messages: what it has is found
/// on first use; a Python helper stays loaded from then on.
pub struct Stt {
    setting: Option<String>,
    diarization: bool,
    main_speaker: Option<String>,
    path: std::ffi::OsString,
    engine: tokio::sync::OnceCell<Option<SttEngine>>,
    worker: OnceLock<Arc<Worker>>,
}

impl Stt {
    pub fn new(
        setting: Option<String>,
        diarization: bool,
        main_speaker: Option<String>,
        path: std::ffi::OsString,
    ) -> Stt {
        Stt {
            setting,
            diarization,
            main_speaker,
            path,
            engine: tokio::sync::OnceCell::new(),
            worker: OnceLock::new(),
        }
    }

    async fn engine(&self) -> Option<&SttEngine> {
        self.engine
            .get_or_init(|| async {
                let setting = self.setting.clone();
                let (diarization, main_speaker, path) = (self.diarization, self.main_speaker.clone(), self.path.clone());
                let found = tokio::task::spawn_blocking(move || detect_stt(setting.as_deref(), diarization, main_speaker.as_deref(), &path)).await.ok().flatten();
                match &found {
                    Some(engine) => tracing::info!(?engine, "speech to text"),
                    None => tracing::info!("no speech to text on this computer: agents transcribe voice messages themselves"),
                }
                found
            })
            .await
            .as_ref()
    }

    /// What it uses, for the page: "mlx-whisper", "whisper.cpp", "faster-whisper".
    pub async fn name(&self) -> Option<&'static str> {
        Some(match self.engine().await? {
            SttEngine::Python { backend: "mlx", .. } => "mlx-whisper",
            SttEngine::Python { .. } => "faster-whisper",
            SttEngine::WhisperCpp { .. } => "whisper.cpp",
            SttEngine::Sherpa { .. } => "sherpa-onnx",
        })
    }

    fn worker(&self, engine: &SttEngine) -> Option<&Arc<Worker>> {
        match engine {
            SttEngine::Python {
                python,
                backend,
                model,
            } => Some(self.worker.get_or_init(|| {
                Worker::new(
                    "the speech model",
                    python.clone(),
                    vec![
                        "-I".into(),
                        "-c".into(),
                        STT_WORKER.into(),
                        (*backend).into(),
                        model.clone(),
                    ],
                    None,
                )
            })),
            SttEngine::Sherpa { .. } => None, // it has its own worker (sherpa_stt_worker)
            SttEngine::WhisperCpp { .. } => None,
        }
    }

    /// Load the model ahead (a page entering a voice conversation).
    pub async fn warm(&self) {
        if let Some(engine) = self.engine().await
            && let Some(worker) = self.worker(engine)
        {
            worker.warm();
        }
    }

    /// The words in `wav`. Waits up to `wait_ready` for a model still loading.
    pub async fn transcribe(&self, wav: &Path, wait_ready: Duration) -> Result<Transcript, String> {
        let engine = self
            .engine()
            .await
            .ok_or("no speech to text on this computer")?
            .clone();
        let began = Instant::now();
        let transcript = match &engine {
            SttEngine::Python { .. } => {
                let worker = self.worker(&engine).expect("a worker engine has a worker");
                let answer = worker
                    .ask(&json!({ "path": wav }), wait_ready, Duration::from_secs(60))
                    .await?;
                Transcript {
                    text: answer["text"].as_str().unwrap_or("").trim().to_string(),
                    language: answer["language"].as_str().map(str::to_owned),
                    ..Default::default()
                }
            }
            SttEngine::Sherpa {
                model_dir,
                diarization,
            } => {
                let python = tokio::task::spawn_blocking(voice_python)
                    .await
                    .map_err(|e| e.to_string())??;
                let worker = sherpa_stt_worker(python, model_dir.clone(), diarization.clone());
                let answer = worker
                    .ask(
                        &json!({ "path": wav }),
                        wait_ready,
                        Duration::from_secs(120),
                    )
                    .await?;
                let segments = answer["segments"]
                    .as_array()
                    .map(|list| {
                        list.iter()
                            .map(|s| SpeakerSegment {
                                start: s["start"].as_f64().unwrap_or(0.0),
                                end: s["end"].as_f64().unwrap_or(0.0),
                                speaker: s["speaker"].as_i64().unwrap_or(0) as i32,
                                text: s["text"].as_str().unwrap_or("").to_string(),
                                main: s["main"].as_bool().unwrap_or(false),
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                Transcript {
                    text: answer["text"].as_str().unwrap_or("").trim().to_string(),
                    language: answer["language"].as_str().map(str::to_owned),
                    speaker: answer["speaker"].as_i64().map(|v| v as i32),
                    segments,
                }
            }
            SttEngine::WhisperCpp { cli, model } => {
                let output = tokio::time::timeout(
                    Duration::from_secs(60),
                    Command::new(cli)
                        .arg("-m")
                        .arg(model)
                        .arg("-f")
                        .arg(wav)
                        .args(["-l", "auto", "-nt", "-np"])
                        .kill_on_drop(true)
                        .output(),
                )
                .await
                .map_err(|_| "whisper.cpp took too long".to_string())?
                .map_err(|e| format!("cannot run whisper.cpp: {e}"))?;
                if !output.status.success() {
                    return Err("whisper.cpp failed".into());
                }
                Transcript {
                    text: String::from_utf8_lossy(&output.stdout).trim().to_string(),
                    ..Default::default()
                }
            }
        };
        tracing::info!(
            ms = began.elapsed().as_millis() as u64,
            chars = transcript.text.chars().count(),
            "transcribed a voice message"
        );
        Ok(transcript)
    }
}

/// The segmentation and embedding models for speaker diarization, and the
/// person's own voice if they gave one.
fn diarization_setup(main_speaker: Option<&str>) -> Result<Diarization, String> {
    let seg_dir = crate::models::ensure("sherpa-onnx-pyannote-segmentation-3-0")?;
    let emb_dir = crate::models::ensure("3dspeaker-campplus")?;
    let emb_model = emb_dir.join("3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx");
    if !emb_model.is_file() {
        return Err("the speaker embedding model is missing".into());
    }
    let main_speaker = main_speaker.map(PathBuf::from).filter(|p| p.is_file());
    Ok(Diarization {
        seg_dir,
        emb_model,
        main_speaker,
    })
}

/// What this computer can transcribe with (blocking: it asks Python).
fn detect_stt(
    setting: Option<&str>,
    diarization: bool,
    main_speaker: Option<&str>,
    path: &std::ffi::OsStr,
) -> Option<SttEngine> {
    if setting == Some("off") {
        return None;
    }
    let chosen = setting.map(str::to_owned);
    // sherpa-onnx SenseVoice first (fast, multilingual; the model is fetched on
    // first use). A named whisper model falls through to those below.
    if (setting.is_none() || setting == Some("sherpa")) && find_python(path).is_some() {
        let model = default_stt_model();
        if crate::models::known(&model) {
            match crate::models::ensure(&model) {
                Ok(model_dir) => {
                    let diar = if diarization {
                        match diarization_setup(main_speaker) {
                            Ok(d) => Some(d),
                            Err(e) => {
                                tracing::warn!("speaker diarization: {e}");
                                None
                            }
                        }
                    } else {
                        None
                    };
                    return Some(SttEngine::Sherpa {
                        model_dir,
                        diarization: diar,
                    });
                }
                Err(e) => tracing::warn!("sherpa-onnx model {model}: {e}"),
            }
        }
    }
    let python = crate::agents::find_command("python3", path);
    let imports = |module: &str| {
        python.as_ref().is_some_and(|p| {
            std::process::Command::new(p)
                .args(["-I", "-c", &format!("import {module}")])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        })
    };
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) && imports("mlx_whisper") {
        return Some(SttEngine::Python {
            python: python.clone()?,
            backend: "mlx",
            model: chosen.unwrap_or_else(mlx_model),
        });
    }
    for name in ["whisper-cli", "whisper-cpp"] {
        if let Some(cli) = crate::agents::find_command(name, path)
            && let Some(model) = whisper_cpp_model()
        {
            return Some(SttEngine::WhisperCpp { cli, model });
        }
    }
    if imports("faster_whisper") {
        return Some(SttEngine::Python {
            python: python?,
            backend: "faster",
            model: chosen.unwrap_or_else(|| "small".into()),
        });
    }
    None
}

/// The Hugging Face cache, where mlx-whisper keeps its models.
fn hf_cache() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("HF_HUB_CACHE") {
        return Some(dir.into());
    }
    if let Some(dir) = std::env::var_os("HF_HOME") {
        return Some(PathBuf::from(dir).join("hub"));
    }
    crate::home::home_dir().map(|h| h.join(".cache/huggingface/hub"))
}

/// An mlx-whisper model already downloaded, fastest first; else the small one
/// (downloaded on first use, ≈0.5 GB).
fn mlx_model() -> String {
    const MODELS: [&str; 4] = [
        "mlx-community/whisper-small-mlx",
        "mlx-community/whisper-large-v3-turbo",
        "mlx-community/whisper-base-mlx",
        "mlx-community/whisper-tiny-mlx",
    ];
    let cached = |repo: &str| {
        let Some(snapshots) = hf_cache().map(|c| {
            c.join(format!("models--{}", repo.replace('/', "--")))
                .join("snapshots")
        }) else {
            return false;
        };
        std::fs::read_dir(snapshots)
            .into_iter()
            .flatten()
            .flatten()
            .any(|snap| {
                ["weights.npz", "weights.safetensors", "model.safetensors"]
                    .iter()
                    .any(|f| snap.path().join(f).exists())
            })
    };
    MODELS
        .iter()
        .find(|m| cached(m))
        .unwrap_or(&MODELS[0])
        .to_string()
}

/// A whisper.cpp model: `$WHISPER_MODEL`, or the smallest multilingual
/// `ggml-*.bin` in the usual places.
fn whisper_cpp_model() -> Option<PathBuf> {
    if let Some(model) = std::env::var_os("WHISPER_MODEL")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
    {
        return Some(model);
    }
    let home = crate::home::home_dir()?;
    let dirs = [
        home.join(".cache/whisper"),
        home.join(".local/share/whisper"),
        "/opt/homebrew/share/whisper-cpp".into(),
        "/usr/local/share/whisper-cpp".into(),
    ];
    let mut models: Vec<PathBuf> = dirs
        .iter()
        .flat_map(|d| {
            std::fs::read_dir(d)
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
        })
        .filter(|p| {
            p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                n.starts_with("ggml-") && n.ends_with(".bin") && !n.contains(".en")
            })
        })
        .collect();
    let rank = |p: &PathBuf| {
        ["small", "base", "medium", "turbo", "large", "tiny"]
            .iter()
            .position(|s| p.to_string_lossy().contains(s))
            .unwrap_or(9)
    };
    models.sort_by_key(rank);
    models.into_iter().next()
}

/// The first Piper model (`*.onnx`) in `$PIPER_MODEL` or `~/.local/share/piper`.
fn piper_model() -> Option<PathBuf> {
    if let Some(model) = std::env::var_os("PIPER_MODEL")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
    {
        return Some(model);
    }
    let dir = crate::home::home_dir()?.join(".local/share/piper");
    let mut models: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "onnx"))
        .collect();
    models.sort();
    models.into_iter().next()
}

/// The text's language, roughly, by its script: `zh`, `ja`, `ko` or `None`
/// (anything else: the system's default voice).
pub fn script_language(text: &str) -> Option<&'static str> {
    let (mut han, mut kana, mut hangul, mut latin) = (0, 0, 0, 0);
    for c in text.chars() {
        match c as u32 {
            0x3040..=0x30FF => kana += 1,
            0xAC00..=0xD7AF | 0x1100..=0x11FF => hangul += 1,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF => han += 1,
            _ if c.is_ascii_alphabetic() => latin += 1,
            _ => {}
        }
    }
    // A CJK character carries about a word; Latin letters about a fifth.
    let latin_words = latin / 5;
    if kana > 0 && kana + han > latin_words {
        Some("ja")
    } else if hangul > latin_words && hangul > 0 {
        Some("ko")
    } else if han > latin_words && han > 0 {
        Some("zh")
    } else {
        None
    }
}

/// A macOS voice for the text's language: one of Apple's natural ones
/// when installed, else any voice of that language that is not a novelty.
fn say_voice(text: &str) -> Option<String> {
    let language = script_language(text)?;
    let (locale, preferred): (&str, &[&str]) = match language {
        "zh" => ("zh_CN", &["Tingting", "Meijia", "Sinji"]),
        "ja" => ("ja_JP", &["Kyoko", "Otoya"]),
        _ => ("ko_KR", &["Yuna"]),
    };
    let voices = say_voices();
    let of_language = |v: &&(String, String)| v.1.starts_with(&locale[..2]);
    for name in preferred {
        if voices
            .iter()
            .filter(of_language)
            .any(|v| v.0 == *name || v.0.starts_with(&format!("{name} (")))
        {
            return Some((*name).to_string());
        }
    }
    voices
        .iter()
        .filter(|v| v.1 == locale)
        .chain(voices.iter().filter(of_language))
        .map(|v| v.0.clone())
        .next()
}

/// `say -v '?'`: (name, locale), read once.
fn say_voices() -> &'static [(String, String)] {
    static VOICES: OnceLock<Vec<(String, String)>> = OnceLock::new();
    VOICES.get_or_init(|| {
        let Ok(output) = std::process::Command::new("say").args(["-v", "?"]).output() else {
            return Vec::new();
        };
        parse_say_voices(&String::from_utf8_lossy(&output.stdout))
    })
}

fn parse_say_voices(listing: &str) -> Vec<(String, String)> {
    listing
        .lines()
        .filter_map(|line| {
            let before = line.split('#').next()?.trim_end();
            let (name, locale) = before.rsplit_once(char::is_whitespace)?;
            let locale = locale.trim();
            let valid = locale.len() >= 5 && locale.as_bytes()[2] == b'_';
            // "Eddy (Chinese (China mainland))" → "Eddy (Chinese (China mainland))":
            // `say -v` takes the full name.
            valid.then(|| (name.trim().to_string(), locale.to_string()))
        })
        .collect()
}

fn espeak_voice(text: &str) -> Option<String> {
    script_language(text).map(|l| if l == "zh" { "cmn".into() } else { l.into() })
}

/// Where webacp keeps short-lived files of `kind`; files older than a day
/// are removed on the way.
fn scratch_dir(kind: &str) -> Result<PathBuf, String> {
    let dir = std::env::temp_dir().join("webacp").join(kind);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    prune(&dir, Duration::from_secs(24 * 3600));
    Ok(dir)
}

fn prune(dir: &Path, age: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|d| d > age);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn unique() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    ms * 1000 + NEXT.fetch_add(1, Ordering::Relaxed) % 1000
}

/// Save a voice message (base64 audio) for an agent that does not take
/// audio, and say what to do with it. The file stays a day.
pub fn save_voice(data: &str, mime: &str) -> Result<(PathBuf, String), String> {
    use base64::Engine as _;
    let audio = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|_| "the audio is not base64".to_string())?;
    let extension = match mime.split(';').next().unwrap_or("").trim() {
        "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
        "audio/webm" => "webm",
        "audio/ogg" => "ogg",
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" | "audio/aac" => "m4a",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/flac" => "flac",
        _ => "bin",
    };
    let dir = scratch_dir("voice")?;
    let path = dir.join(format!("voice-{}.{extension}", unique()));
    std::fs::write(&path, &audio).map_err(|e| format!("cannot save the voice message: {e}"))?;
    let seconds = if extension == "wav" {
        wav_seconds(&audio)
    } else {
        None
    };
    let length = seconds.map(|s| format!(", {s:.0} s")).unwrap_or_default();
    let note = format!(
        "[The person sent a voice message instead of typing. It is saved at {} ({mime}{length}). \
         Transcribe it locally and treat the words as what they said to you: use a speech-to-text tool \
         on this computer (whisper.cpp's whisper-cli, mlx_whisper, faster-whisper or openai-whisper, \
         whichever is installed; if none is, install a light one, e.g. `brew install whisper-cpp` with a \
         small model, or `pip install faster-whisper`). Do not send the audio to an online service. \
         Answer what they said, in the language they spoke, without describing the transcription \
         steps unless something went wrong.]",
        path.display()
    );
    Ok((path, note))
}

/// The text that replaces a voice message the device transcribed.
pub fn transcribed_note(transcript: &Transcript, path: &Path) -> String {
    format!(
        "[Voice message, transcribed on this computer: «{}»]\n(The recording is at {} if you need to listen again; answer what they said, in the language they spoke.)",
        transcript.text,
        path.display()
    )
}

/// The length of a PCM WAV file, from its header.
fn wav_seconds(audio: &[u8]) -> Option<f64> {
    if audio.len() < 44 || &audio[0..4] != b"RIFF" || &audio[8..12] != b"WAVE" {
        return None;
    }
    let byte_rate = u32::from_le_bytes(audio[28..32].try_into().ok()?);
    (byte_rate > 0).then(|| (audio.len() - 44) as f64 / byte_rate as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn languages_by_script() {
        assert_eq!(script_language("你好，今天天气怎么样？"), Some("zh"));
        assert_eq!(script_language("こんにちは、元気ですか"), Some("ja"));
        assert_eq!(script_language("안녕하세요"), Some("ko"));
        assert_eq!(script_language("Hello there, how are you?"), None);
        assert_eq!(script_language("Run `cargo test` 然后看看"), Some("zh"));
        assert_eq!(
            script_language("The word 你好 means hello in Chinese, used widely."),
            None
        );
    }

    #[tokio::test]
    #[ignore]
    async fn sherpa_speaks() {
        // Manual: python3 + sherpa-onnx + the model in the data dir. The default
        // (MeloTTS) must speak English too, not only Chinese.
        let (mime, audio) =
            speak_sherpa(&default_tts_model(None), "Hello, how are you today?", None)
                .await
                .expect("speech");
        assert_eq!(mime, "audio/wav");
        assert!(audio.len() > 20000, "got {} bytes of English", audio.len());
        // Plain Chinese goes to the Chinese-and-English model and speaks too.
        let (_, chinese) = speak_sherpa(&default_tts_model(None), "你好，今天过得怎么样？", None)
            .await
            .expect("speech");
        assert!(
            chinese.len() > 20000,
            "got {} bytes of Chinese",
            chinese.len()
        );
    }

    #[test]
    fn system_engine_never_uses_sherpa() {
        let setting = SpeechConfig {
            engine: Some("system".into()),
            ..Default::default()
        };
        let path = std::env::var_os("PATH").unwrap_or_default();
        assert!(!matches!(
            Engine::detect(&setting, path.as_os_str()),
            Some(Engine::Sherpa { .. })
        ));
    }

    #[tokio::test]
    #[ignore]
    async fn sherpa_transcribes() {
        // Manual: python3 + sherpa-onnx + the SenseVoice model in the data dir,
        // and a 16 kHz WAV at WEBACP_TEST_WAV (default /tmp/sherpa-test/zh.wav).
        let path = std::env::var_os("PATH").unwrap_or_default();
        let stt = Stt::new(None, false, None, path);
        let wav = PathBuf::from(
            std::env::var("WEBACP_TEST_WAV").unwrap_or_else(|_| "/tmp/sherpa-test/zh.wav".into()),
        );
        let t = stt
            .transcribe(&wav, Duration::from_secs(180))
            .await
            .expect("transcribe");
        assert!(
            t.text.contains("语音") || t.text.contains("你好"),
            "got: {}",
            t.text
        );
        assert_eq!(t.language.as_deref(), Some("zh"));
    }

    #[tokio::test]
    #[ignore]
    async fn sherpa_diarizes() {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let stt = Stt::new(None, true, None, path);
        let wav = PathBuf::from(
            std::env::var("WEBACP_TEST_WAV").unwrap_or_else(|_| "/tmp/sherpa-test/zh.wav".into()),
        );
        let t = stt
            .transcribe(&wav, Duration::from_secs(180))
            .await
            .expect("transcribe");
        assert!(
            t.text.contains("语音") || t.text.contains("你好"),
            "got: {}",
            t.text
        );
        assert!(!t.segments.is_empty(), "no speaker segments");
        assert!(t.speaker.is_some());
    }

    #[test]
    fn say_listing() {
        let listing = "Albert              en_US    # Hello! My name is Albert.\n\
                       Tingting (Chinese (China mainland)) zh_CN    # 你好！我叫婷婷。\n\
                       Meijia              zh_TW    # 你好，我叫美佳。\n";
        let voices = parse_say_voices(listing);
        assert_eq!(voices[0], ("Albert".into(), "en_US".into()));
        assert_eq!(
            voices[1],
            ("Tingting (Chinese (China mainland))".into(), "zh_CN".into())
        );
        assert_eq!(voices[2].1, "zh_TW");
    }

    #[test]
    fn helper_scripts_keep_their_escapes() {
        // A real newline inside a string literal breaks the script.
        assert!(MAC_SYNTH.contains(r"JSON.stringify(o) + '\n'"));
        assert!(MAC_SYNTH.contains(r"indexOf('\n')"));
        assert!(STT_WORKER.contains(r#"ensure_ascii=False) + "\n""#));
        assert!(WIN_SYNTH.contains(r#"'{"ready":true}'"#));
    }

    #[test]
    fn wav_length() {
        let mut wav = vec![0u8; 44 + 32_000];
        wav[0..4].copy_from_slice(b"RIFF");
        wav[8..12].copy_from_slice(b"WAVE");
        wav[28..32].copy_from_slice(&32_000u32.to_le_bytes());
        assert_eq!(wav_seconds(&wav), Some(1.0));
    }
}
