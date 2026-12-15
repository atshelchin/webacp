// Sandbox bundle `pq`: `await genui.lib('pq')`. The API lives in src/algo/pq.ts.
import { pq as api } from '../algo/pq.ts';

(globalThis as any).GenUILib = { ...(globalThis as any).GenUILib, pq: api };
