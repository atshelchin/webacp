# MOSS-TTS-Nano

- Model: MOSS-TTS-Nano-100M, by OpenMOSS (MOSI.AI): https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano-100M-ONNX
- Audio codec: MOSS-Audio-Tokenizer-Nano, by OpenMOSS: https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX
- License: Apache-2.0. Full text in `LICENSE`.
- webacp redistributes the official ONNX files unmodified (sha256 in webacp's `crates/webacp-speech/catalog.json`). webacp's engine is its own Rust implementation of OpenMOSS's ONNX runtime (Apache-2.0).
- The manifest carries the model's built-in voices; webacp offers only those listed in its catalog.
