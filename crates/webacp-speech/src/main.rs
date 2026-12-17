//! webacp-speech: webacp starts it and talks to it over standard input and
//! output (`proto`). Two commands for people working on it:
//!
//!   webacp-speech --models <dir>                       the speech program
//!   webacp-speech transcribe <models> <model> <wav> [lang]
//!   webacp-speech say <models> <model:voice> <lang> <text> <out.wav>
//!   webacp-speech resample <in.wav> <out.wav> <rate>

use std::path::PathBuf;
use std::time::Instant;

use webacp_speech::{audio, catalog::Catalog, engine, worker};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("transcribe") if args.len() >= 4 => transcribe(&args[1], &args[2], &args[3], args.get(4).map(String::as_str)),
        Some("say") if args.len() == 6 => say(&args[1], &args[2], &args[3], &args[4], &args[5]),
        Some("--models") if args.len() == 2 => worker::run(PathBuf::from(&args[1])),
        Some("resample") if args.len() == 4 => resample(&args[1], &args[2], &args[3]),
        _ => Err("usage: webacp-speech --models <dir> | transcribe <models> <model> <wav> [lang] | say <models> <model:voice> <lang> <text> <out.wav>".into()),
    };
    if let Err(e) = result {
        eprintln!("webacp-speech: {e}");
        std::process::exit(1);
    }
}

fn transcribe(models: &str, model: &str, wav: &str, lang: Option<&str>) -> Result<(), String> {
    let catalog = Catalog::builtin();
    let m = catalog.models.get(model).ok_or("no such model")?;
    let t0 = Instant::now();
    let mut r = engine::open_stt(&PathBuf::from(models).join(model), m)?;
    let loaded = t0.elapsed();
    let pcm = audio::read_wav(&std::fs::read(wav).map_err(|e| e.to_string())?)?;
    let samples = audio::resample(&pcm.samples, pcm.rate, 16_000);
    let t1 = Instant::now();
    let t = r.transcribe(&samples, lang)?;
    let took = t1.elapsed();
    println!(
        "{}\t[{} {}] load {:.2}s, rtf {:.3}",
        t.text,
        t.lang.unwrap_or_default(),
        t.sound.unwrap_or_default(),
        loaded.as_secs_f32(),
        took.as_secs_f32() / (samples.len() as f32 / 16_000.0)
    );
    Ok(())
}

fn resample(input: &str, output: &str, rate: &str) -> Result<(), String> {
    let pcm = audio::read_wav(&std::fs::read(input).map_err(|e| e.to_string())?)?;
    let rate: u32 = rate.parse().map_err(|_| "rate: a number")?;
    let out = audio::resample(&pcm.samples, pcm.rate, rate);
    std::fs::write(output, audio::wav_bytes(&out, rate)).map_err(|e| e.to_string())
}

fn say(models: &str, voice: &str, lang: &str, text: &str, out: &str) -> Result<(), String> {
    let catalog = Catalog::builtin();
    let (id, m, v) = catalog.voice(voice).ok_or("no such voice")?;
    let mut s = engine::open_tts(&PathBuf::from(models).join(id), m)?;
    let t0 = Instant::now();
    let mut first = None;
    let mut all = Vec::new();
    s.speak(text, lang, &v.id, &mut |chunk| {
        first.get_or_insert(t0.elapsed());
        all.extend_from_slice(chunk);
        true
    })?;
    let took = t0.elapsed();
    std::fs::write(out, audio::wav_bytes(&all, s.rate())).map_err(|e| e.to_string())?;
    let secs = all.len() as f32 / s.rate() as f32;
    println!(
        "{secs:.2}s of speech, first audio {:.3}s, rtf {:.3}",
        first.unwrap_or_default().as_secs_f32(),
        took.as_secs_f32() / secs
    );
    Ok(())
}
