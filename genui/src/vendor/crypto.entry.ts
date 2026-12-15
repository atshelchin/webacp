// Sandbox bundle `crypto`: `await genui.lib('crypto')`. The API lives in src/algo/crypto.ts.
import { crypto as api } from '../algo/crypto.ts';

(globalThis as any).GenUILib = { ...(globalThis as any).GenUILib, crypto: api };
