// Which widgets were running when their page stopped. Chrome runs a sandboxed frame in a
// process of its own; Firefox and Safari run it in the page's. A script that never yields
// therefore freezes the page there, no code of the page can stop it, and a reload would run
// it again: the conversation could never be opened. So a widget is marked in localStorage
// while it runs, and the mark goes when the widget ends or the page is left or hidden. A
// mark that is still there belongs to a page that stopped: that widget then waits for a click.
// What this cannot do: save the page the first time, or a loop that starts in a hidden tab.
import { fingerprint } from '../fingerprint.ts';
import { type AppStorage, createStorage } from '../storage.ts';
import { WIDGET_LIMITS } from './messages.ts';

const KEY = 'running';
const MAX_MARKS = 50;
/** A running widget answers every hangMs / 3 (frame.ts): a mark this old has missed two answers. */
export const STALE_MS = (WIDGET_LIMITS.hangMs / 3) * 2;

interface Mark {
	/** When the widget last answered (Date.now()). */
	at: number;
	/** The tab it runs in: a mark this tab finds when it loads was left by its own last page. */
	tab: string;
}

export interface Running {
	/** The widget answered. */
	beat(): void;
	/** It ended. `hung`: it did not answer any more, so its mark stays. */
	end(hung?: boolean): void;
}

export interface Fuse {
	/** The page (or the widget) stopped while this code ran: it should not start by itself. */
	blown(code: string): boolean;
	/** This code starts now. */
	run(code: string): Running;
	/** The page is left or hidden: nothing here can be told from a page that stopped. */
	lift(): void;
	/** It is back. */
	mark(): void;
}

export function createFuse(prefs: Pick<AppStorage, 'getPref' | 'setPref'>, tab: string, now: () => number = Date.now): Fuse {
	/** What runs in this page: name of the code → how many widgets run it. */
	const here = new Map<string, number>();

	const read = (): Record<string, Mark> => {
		try {
			const v: unknown = JSON.parse(prefs.getPref(KEY) ?? '{}');
			return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Mark>) : {};
		} catch {
			return {};
		}
	};
	const change = (add: Iterable<string>, remove: Iterable<string> = []) => {
		const marks = read();
		for (const name of remove) delete marks[name];
		for (const name of add) marks[name] = { at: now(), tab };
		const newest = Object.entries(marks).sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0)).slice(0, MAX_MARKS);
		prefs.setPref(KEY, newest.length ? JSON.stringify(Object.fromEntries(newest)) : null);
	};

	return {
		blown(code) {
			const name = fingerprint(code);
			const mark = read()[name];
			if (!mark || here.has(name)) return false;
			// Another tab may be running it right now, and well.
			return mark.tab === tab || !(now() - mark.at < STALE_MS);
		},
		run(code) {
			const name = fingerprint(code);
			here.set(name, (here.get(name) ?? 0) + 1);
			change([name]);
			let ended = false;
			return {
				beat: () => void (ended || change([name])),
				end(hung = false) {
					if (ended) return;
					ended = true;
					const left = here.get(name)! - 1;
					if (left) return void here.set(name, left);
					here.delete(name);
					if (!hung) change([], [name]);
				},
			};
		},
		lift: () => void (here.size && change([], here.keys())),
		mark: () => void (here.size && change(here.keys())),
	};
}

/** This tab's name: kept over a reload, different in every other tab. */
function tabName(): string {
	try {
		const kept = sessionStorage.getItem('genui:tab');
		if (kept) return kept;
		const name = crypto.randomUUID();
		sessionStorage.setItem('genui:tab', name);
		return name;
	} catch {
		return crypto.randomUUID();
	}
}

let shared: Fuse | null = null;
/** The page's fuse (made with the first widget). */
export function pageFuse(): Fuse {
	if (shared) return shared;
	const fuse = (shared = createFuse(createStorage('widgets', { backend: null }), tabName()));
	document.addEventListener('visibilitychange', () => (document.hidden ? fuse.lift() : fuse.mark()));
	addEventListener('pagehide', () => fuse.lift());
	return fuse;
}
