# canto-tts-nano

- Model: canto-tts-nano, by typangaa: https://huggingface.co/typangaa/canto-tts-nano. A Hong Kong Cantonese fine-tune of MOSS-TTS-Nano (OpenMOSS), with OpenMOSS's MOSS-Audio-Tokenizer-Nano codec.
- License: Apache-2.0. Full text in `LICENSE`.
- `g2p/`: the Jyutping dictionaries of canto-hk-g2p 2.6.1 (https://github.com/typangaa/canto-hk-g2p, Apache-2.0), as shipped in its Python wheel. They are built from:
  - rime-cantonese (https://github.com/rime/rime-cantonese), by CanCLID contributors: CC-BY-4.0;
  - the Unicode Unihan database (kCantonese), by Unicode, Inc.: Unicode License v3 (text in `LICENSE`);
  - a hand-curated list of Hong Kong colloquial characters from canto-hk-g2p: Apache-2.0;
  - polyphone rankings from ToJyutping (https://github.com/CanCLID/ToJyutping, BSD-2-Clause), used only when building them.
- webacp redistributes these files unmodified (sha256 in webacp's `crates/webacp-speech/catalog.json`). webacp's engine is its own Rust implementation; it uses canto-hk-g2p's Rust library.
