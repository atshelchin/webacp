// Sandbox bundle `eth`: `await genui.lib('eth')`. The API lives in src/algo/eth.ts.
import { eth as api } from '../algo/eth.ts';

(globalThis as any).GenUILib = { ...(globalThis as any).GenUILib, eth: api };
