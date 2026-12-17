// The built-in `app.api` capability: a declarative GenUI button/form invokes a
// zero-NPM-dependency Bun TypeScript endpoint in this app's `api/` folder via
// `_webacp/api`, optionally storing the JSON response body at `params.into`.
import type { Capability } from '../core/actions.ts';
import { checkPath, isPlainObject } from '../core/protocol.ts';
import type { Hub } from './types.ts';

export const APP_API = 'app.api';

export function appApiCapability(hub: () => Hub | null): Capability {
	return {
		description:
			'calls a local Bun TypeScript endpoint in this app’s api/ folder (zero LLM tokens); params {"path": "/route", "method"?: "GET"|"POST", "query"?: {...}, "body"?: ..., "into"?: statePath, "toast"?: string}',
		async handler(params) {
			const h = hub();
			const conv = h?.current.peek();
			if (!h || !conv) return {};
			const reqPath = typeof params.path === 'string' ? params.path.trim() : '';
			if (!reqPath) throw new Error('app.api requires params.path');
			const method = typeof params.method === 'string' && params.method.trim() ? params.method.trim().toUpperCase() : undefined;
			let query: Record<string, string> | undefined;
			if (isPlainObject(params.query)) {
				query = {};
				for (const [k, v] of Object.entries(params.query)) query[k] = String(v);
			}
			const res = await conv.callAppApi({
				path: reqPath,
				...(method ? { method } : {}),
				...(query ? { query } : {}),
				...('body' in params ? { body: params.body } : {}),
			});
			if (!res.ok) {
				const errMsg =
					isPlainObject(res.body) && typeof res.body.error === 'string'
						? res.body.error
						: `API ${res.status}`;
				throw new Error(errMsg);
			}
			const out: { state?: Record<string, unknown>; toast?: string } = {};
			if (typeof params.into === 'string' && params.into.trim() && !checkPath(params.into.trim(), true)) {
				out.state = { [params.into.trim()]: res.body };
			}
			if (typeof params.toast === 'string' && params.toast.trim()) {
				out.toast = params.toast.trim().slice(0, 200);
			}
			return out;
		},
	};
}
