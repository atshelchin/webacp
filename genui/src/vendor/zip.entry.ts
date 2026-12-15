// Sandbox bundle `zip`: `await genui.lib('zip')`. The API lives in src/algo/zip.ts.
import { zip as api } from '../algo/zip.ts';

(globalThis as any).GenUILib = { ...(globalThis as any).GenUILib, zip: api };
