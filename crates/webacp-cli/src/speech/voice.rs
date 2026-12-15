//! Voice messages for an agent that does not take audio (`docs/PROTOCOL.md`
//! §3.8): the page hears them itself (in the browser) and sends the words;
//! when it could not (its speech model still downloading, a browser that
//! cannot run it), the recording arrives as an `audio` block, is saved here
//! as a file, and the agent is told where it is and to transcribe it on this
//! computer. webacp itself no longer has speech of its own (0.7, DESIGN.md
//! §13 step 3).

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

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

fn wav_seconds(audio: &[u8]) -> Option<f64> {
    if audio.len() < 44 || &audio[0..4] != b"RIFF" || &audio[8..12] != b"WAVE" {
        return None;
    }
    let byte_rate = u32::from_le_bytes(audio[28..32].try_into().ok()?);
    (byte_rate > 0).then(|| (audio.len() - 44) as f64 / byte_rate as f64)
}
