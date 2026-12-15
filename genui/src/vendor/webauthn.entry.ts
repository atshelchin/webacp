// Sandbox bundle `webauthn`: `await genui.lib('webauthn')`. The API lives in src/algo/webauthn.ts.
import { webauthn as api } from '../algo/webauthn.ts';

(globalThis as any).GenUILib = { ...(globalThis as any).GenUILib, webauthn: api };
