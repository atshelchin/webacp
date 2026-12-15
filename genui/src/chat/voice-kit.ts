// The voice chunk: the speaker (reading aloud, with the computer's voice or the browser's),
// read-along, the browser's microphone and audio. Loaded by ./voice-load.ts at the first use
// of a voice feature (the page preloads it when the pointer nears one).
export { ReadAlong, pageLanguage } from './read-along.ts';
export { PcmPlayer, Speaker, browserAudioOut, openBrowserMic } from './voice.ts';
