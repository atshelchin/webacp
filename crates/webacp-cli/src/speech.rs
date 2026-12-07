//! Speech on this computer, for pages that talk with the agent:
//!
//! - Text to speech (`_webacp/speak`): the computer's own voice, never an
//!   online service. In order: a command set in `config.toml` (`[speech]`,
//!   e.g. Kokoro or a Piper model of your choice), Piper with a model in
//!   `~/.local/share/piper`, the system voice (macOS `say`, Windows SAPI),
//!   then espeak-ng.
//! - Voice messages: an agent that does not take audio gets the recording
//!   as a file, with a note to transcribe it (installing whisper if it has
//!   none); see [`save_voice`].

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
}

#[derive(Debug, Clone)]
pub enum Engine {
    Custom { command: PathBuf, args: Vec<String> },
    Piper { command: PathBuf, model: PathBuf },
    Say,
    Sapi,
    Espeak { command: PathBuf },
}

/// Longest text spoken at once.
pub const MAX_SPEAK_CHARS: usize = 4000;
const SPEAK_TIMEOUT: Duration = Duration::from_secs(60);

impl Engine {
    /// What to tell the page.
    pub fn name(&self) -> String {
        match self {
            Engine::Custom { command, .. } => {
                command.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "custom".into())
            }
            Engine::Piper { .. } => "piper".into(),
            Engine::Say => "say".into(),
            Engine::Sapi => "sapi".into(),
            Engine::Espeak { .. } => "espeak-ng".into(),
        }
    }

    /// The engine this computer has, if any.
    pub fn detect(config: &SpeechConfig, path: &std::ffi::OsStr) -> Option<Engine> {
        if config.enabled == Some(false) {
            return None;
        }
        if let Some(command) = &config.command {
            return match crate::agents::find_command(command, path) {
                Some(command) => Some(Engine::Custom { command, args: config.args.clone() }),
                None => {
                    tracing::warn!(command, "the speech command in config.toml was not found");
                    None
                }
            };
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

    /// `text` spoken: (MIME type, audio).
    pub async fn speak(&self, text: &str, voice: Option<&str>) -> Result<(&'static str, Vec<u8>), String> {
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
                c.args(args.iter().map(|a| a.replace("{text}", &text_file.to_string_lossy()).replace("{out}", &out.to_string_lossy())));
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
                c.args(["--file-format=m4af", "--data-format=aac", "-o"]).arg(&out).arg("-f").arg(&text_file);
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
        };
        command.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
        let outcome = tokio::time::timeout(SPEAK_TIMEOUT, command.output()).await;
        let _ = std::fs::remove_file(&text_file);
        let result = match outcome {
            Err(_) => Err("speech took longer than a minute".to_string()),
            Ok(Err(e)) => Err(format!("cannot run {}: {e}", self.name())),
            Ok(Ok(output)) if !output.status.success() => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                Err(format!("{} failed: {}", self.name(), stderr.lines().last().unwrap_or("no message")))
            }
            Ok(Ok(_)) => std::fs::read(&out).map(|audio| (mime, audio)).map_err(|e| format!("{} wrote no audio: {e}", self.name())),
        };
        let _ = std::fs::remove_file(&out);
        result
    }
}

/// The first Piper model (`*.onnx`) in `$PIPER_MODEL` or `~/.local/share/piper`.
fn piper_model() -> Option<PathBuf> {
    if let Some(model) = std::env::var_os("PIPER_MODEL").map(PathBuf::from).filter(|p| p.is_file()) {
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
        if voices.iter().filter(of_language).any(|v| v.0 == *name || v.0.starts_with(&format!("{name} ("))) {
            return Some((*name).to_string());
        }
    }
    voices.iter().filter(|v| v.1 == locale).chain(voices.iter().filter(of_language)).map(|v| v.0.clone()).next()
}

/// `say -v '?'`: (name, locale), read once.
fn say_voices() -> &'static [(String, String)] {
    static VOICES: OnceLock<Vec<(String, String)>> = OnceLock::new();
    VOICES.get_or_init(|| {
        let Ok(output) = std::process::Command::new("say").args(["-v", "?"]).output() else { return Vec::new() };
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
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let old = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| now.duration_since(t).ok()).is_some_and(|d| d > age);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn unique() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    ms * 1000 + NEXT.fetch_add(1, Ordering::Relaxed) % 1000
}

/// Save a voice message (base64 audio) for an agent that does not take
/// audio, and say what to do with it. The file stays a day.
pub fn save_voice(data: &str, mime: &str) -> Result<(PathBuf, String), String> {
    use base64::Engine as _;
    let audio = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|_| "the audio is not base64".to_string())?;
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
    let seconds = if extension == "wav" { wav_seconds(&audio) } else { None };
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
        assert_eq!(script_language("The word 你好 means hello in Chinese, used widely."), None);
    }

    #[test]
    fn say_listing() {
        let listing = "Albert              en_US    # Hello! My name is Albert.\n\
                       Tingting (Chinese (China mainland)) zh_CN    # 你好！我叫婷婷。\n\
                       Meijia              zh_TW    # 你好，我叫美佳。\n";
        let voices = parse_say_voices(listing);
        assert_eq!(voices[0], ("Albert".into(), "en_US".into()));
        assert_eq!(voices[1], ("Tingting (Chinese (China mainland))".into(), "zh_CN".into()));
        assert_eq!(voices[2].1, "zh_TW");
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
