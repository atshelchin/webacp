// Opening a file the agent named (WebACP §3.12, `_webacp/file/read`). A chunk of its own, loaded
// on the first click (conversation.ts openFile): small pictures and text show in the thread, audio
// and video play in it, anything else downloads. A file too big to read whole is read in parts on
// a 0.9+ computer (`offset` / `length`, 1 MiB each), with progress and Cancel, into one Blob; older
// computers do not know `offset` (they would read it whole), so the version decides. Each refusal of
// the computer has its own words: no such method (update), a file that may hold passwords or keys
// (-32001, 0.9+), outside the shared folders, no such file, a folder, too large.
import { type ChatStrings, chatStrings, fill } from './strings.ts';
import type { Thread } from './thread.ts';
import type { ChatEnv, TransferItem } from './types.ts';
import { lineOf, withoutLine } from '../../../clients/ts/util.ts';
import { atLeast, isObject, message, str } from './util.ts';
import { unbase64 } from './voice-base.ts';

/** Reading in parts: WebACP 0.9.0 and later. */
export const PARTS_SINCE = '0.9.0';
/** One part (the device's most, `MAX_RANGE`). */
export const PART = 1 << 20;
/** The most this page assembles in memory: a bigger file is not read (the card says so). */
export const MAX_ASSEMBLED = 256 * 1024 * 1024;

const en = {
	secret: 'Your computer never sends files that may hold passwords or keys (.env files, SSH keys, certificates and the like), so {name} is not opened here.',
	outside: '{name} is not in a folder your computer shares with this page, so it cannot be opened here.',
	missing: 'There is no file {name} on your computer (it may have moved).',
	folder: '{name} is a folder, not a file.',
	tooBigOld: '{name} is {size} MB; the webacp on your computer opens files up to {limit} MB here. Update it to 0.9 or later to open bigger files.',
	failed: 'Could not open {name}: {error}',
	changed: '{name} changed while it was being read. Open it again.',
};
const zh: typeof en = {
	secret: '你的电脑从不发送可能存有密码或密钥的文件（.env 文件、SSH 密钥、证书等），所以不在这里打开 {name}。',
	outside: '{name} 不在你的电脑与这个页面共享的文件夹里，无法在这里打开。',
	missing: '你的电脑上没有文件 {name}（可能已经移走）。',
	folder: '{name} 是文件夹，不是文件。',
	tooBigOld: '{name} 有 {size} MB；你电脑上的 webacp 在这里最多打开 {limit} MB 的文件。更新到 0.9 或更高版本后可以打开更大的文件。',
	failed: '无法打开 {name}：{error}',
	changed: '{name} 在读取时被改动了，请重新打开。',
};

/** The strings in the hub's language (`s` is the Chinese table once it is loaded). */
export const fileStrings = (s: ChatStrings) => (s === chatStrings('en') ? en : zh);

/** What a conversation lends: its thread, notices, the computer's version, and the reads under way. */
export interface FileHost {
	s: ChatStrings;
	env: ChatEnv;
	thread: Thread;
	notice(text: string, tone: 'info' | 'error'): void;
	version: string | undefined;
	/** Item id → stop reading it (Conversation.cancelTransfer). */
	transfers: Map<number, () => void>;
	/** `blob:` URLs made here, revoked when the conversation ends. */
	urls: Set<string>;
}

type Request = (method: string, params: unknown) => Promise<any>;

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const mimeOf = (v: unknown) => (typeof v === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(v) ? v : 'application/octet-stream');
const media = (mime: string) => /^(audio|video)\//.test(mime);
/** The file changed on the computer while it was being read. */
class Changed extends Error {}

/** The person's words for a refusal of `file/read`; `large`: too big to read whole (with the sizes in MB). */
export function readRefusal(error: unknown, name: string, s: ChatStrings): { text: string; tone: 'info' | 'error'; large?: { size: number; limit: number } } {
	const f = fileStrings(s);
	const code = (error as { code?: unknown })?.code;
	const why = message(error);
	if (code === -32601) return { text: s.fileUpdate, tone: 'info' };
	if (code === -32001) return { text: fill(f.secret, { name }), tone: 'info' };
	if (code === -32602) {
		const big = /is (\d+) MB; up to (\d+) MB/.exec(why);
		if (big) return { text: fill(f.tooBigOld, { name, size: big[1]!, limit: big[2]! }), tone: 'info', large: { size: Number(big[1]), limit: Number(big[2]) } };
		if (/not inside a folder this computer shares/.test(why)) return { text: fill(f.outside, { name }), tone: 'info' };
		if (/: no such file$/.test(why)) return { text: fill(f.missing, { name }), tone: 'error' };
		if (/ is not a file$/.test(why)) return { text: fill(f.folder, { name }), tone: 'info' };
	}
	return { text: fill(f.failed, { name, error: why }), tone: 'error' };
}

/** Open `link`, a path with perhaps a line after it (`src/a.ts:12`, the computer knows only the path): read whole
 * first (2 MB preview); too big on a 0.9+ computer, in parts. */
export async function openFile(host: FileHost, request: Request, link: string): Promise<void> {
	const path = withoutLine(link.trim());
	const line = lineOf(link.trim());
	let file: any;
	try {
		file = await request('_webacp/file/read', { path, preview: true });
	} catch (error) {
		const refused = readRefusal(error, nameOf(path), host.s);
		if (refused.large && atLeast(host.version, PARTS_SINCE)) return readParts(host, request, path);
		host.notice(refused.text, refused.tone);
		return;
	}
	if (!isObject(file)) return;
	const mime = mimeOf(file.mime);
	const name = str(file.name, 300) || nameOf(path);
	const base64 = typeof file.base64 === 'string' && /^[A-Za-z0-9+/=\s]*$/.test(file.base64) ? file.base64.replace(/\s+/g, '') : '';
	if (/^image\/(png|jpeg|gif|webp)$/.test(mime) && base64) host.thread.push({ kind: 'image', src: `data:${mime};base64,${base64}`, from: 'agent' });
	else if (typeof file.text === 'string') host.thread.push({ kind: 'file', name, mime, size: typeof file.size === 'number' ? file.size : file.text.length, text: str(file.text, 2_000_000), ...(line && { line }) });
	else if (base64 && media(mime)) {
		const bytes = unbase64(base64);
		const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
		host.urls.add(url);
		host.thread.push({ kind: 'transfer', name, mime, size: bytes.length, read: bytes.length, state: 'done', url });
	} else if (base64) host.env.download(name, mime, base64);
}

/**
 * Read `path` in parts into one Blob. Each part is added to the Blob as it comes and dropped: a
 * Blob made of a Blob and bytes keeps the Blob by reference, so the file is held once, plus one
 * part. A file that changes meanwhile (size or time) stops the reading.
 */
async function readParts(host: FileHost, request: Request, path: string): Promise<void> {
	const f = fileStrings(host.s);
	let head: any;
	try {
		head = await request('_webacp/file/read', { path, offset: 0, length: 0 });
	} catch (error) {
		const refused = readRefusal(error, nameOf(path), host.s);
		host.notice(refused.text, refused.tone);
		return;
	}
	const size = typeof head?.size === 'number' && head.size >= 0 ? head.size : 0;
	const mime = mimeOf(head?.mime);
	const name = str(head?.name, 300) || nameOf(path);
	const modified = head?.modified;
	if (size > MAX_ASSEMBLED) {
		host.thread.push({ kind: 'transfer', name, mime, size, read: 0, state: 'large' });
		return;
	}
	const item = host.thread.push({ kind: 'transfer', name, mime, size, read: 0, state: 'reading' });
	let stopped = false;
	host.transfers.set(item.id, () => {
		stopped = true;
		host.thread.update<TransferItem>(item.id, (i) => (i.state === 'reading' ? { state: 'cancelled' } : null));
	});
	let blob: Blob | null = new Blob([], { type: mime });
	try {
		for (let offset = 0; offset < size; ) {
			const part = await request('_webacp/file/read', { path, offset, length: PART });
			if (stopped) return;
			const base64 = typeof part?.base64 === 'string' ? part.base64 : '';
			if (part?.offset !== offset || part?.size !== size || part?.modified !== modified || !base64) throw new Changed(fill(f.changed, { name }));
			const bytes = unbase64(base64);
			if (!bytes.length) throw new Changed(fill(f.changed, { name }));
			blob = new Blob([blob!, bytes], { type: mime });
			offset += bytes.length;
			host.thread.update<TransferItem>(item.id, () => ({ read: offset }));
		}
		if (media(mime)) {
			const url = URL.createObjectURL(blob!);
			host.urls.add(url);
			host.thread.update<TransferItem>(item.id, () => ({ state: 'done', url }));
		} else {
			host.env.download(name, mime, blob!);
			host.thread.update<TransferItem>(item.id, () => ({ state: 'done' }));
		}
	} catch (error) {
		if (stopped) return;
		const text = error instanceof Changed ? error.message : readRefusal(error, name, host.s).text;
		host.thread.update<TransferItem>(item.id, () => ({ state: 'failed', error: text }));
	} finally {
		blob = null;
		host.transfers.delete(item.id);
	}
}
