// Sandbox bundle `identicon`: `await genui.lib('identicon')`. The API lives in src/algo/identicon.ts.
import { identicon as api } from '../algo/identicon.ts';

(globalThis as any).GenUILib = { ...(globalThis as any).GenUILib, identicon: api };
