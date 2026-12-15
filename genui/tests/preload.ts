// `bun test` preload (bunfig.toml): jsQR imported by tests reads version 23 with the standard's
// alignment table, as it does in every bundle (src/scan/jsqr-fix.ts).
import { jsqrFixRuntime } from '../src/scan/jsqr-fix.ts';

Bun.plugin(jsqrFixRuntime);

// The voice chunk, loaded up front: hubs in unit tests make their speaker and read-along at
// once, as before it was a chunk (the lazy path runs in the browser suites).
import { loadVoiceKit } from '../src/chat/voice-load.ts';

await loadVoiceKit();
