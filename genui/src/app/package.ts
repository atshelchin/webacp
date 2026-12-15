// The app's package: reference files its makers wrote for the agent (methods, checklists,
// worked examples, scripts as text), next to the short domain instructions. The instructions are
// told to the agent in every session; the package is installed in `package/` of the app's folder
// on the person's computer (through WebACP, by the page: chat/package.ts) and the agent reads a
// file when its subject comes up. Nothing else installs it: outside this page it has no page
// tools to work with.
//
// This file is the part the build and the page share: the manifest (`MANIFEST.json`, written by
// the build next to the files, and by the page on the computer after an install) and the index
// the agent is given. No DOM, no file system.

/** Where the package lives in the app's folder on the computer. */
export const PACKAGE_DIR = 'package';
/** The manifest's name, in the site's package folder and in the computer's. */
export const MANIFEST = 'MANIFEST.json';
/** One more than this would not fit a single `_webacp/workspace/setup` (64) with the manifest. */
export const MAX_PACKAGE_FILES = 63;
/** WebACP's limit for a file an app writes (workspace/app.rs `MAX_FILE_BYTES`). */
export const MAX_PACKAGE_FILE_BYTES = 200_000;
/** A file's line in the index. */
export const MAX_ABOUT = 160;
/** WebACP's `plain` refuses longer paths (300) once `package/` is in front. */
const MAX_PATH = 240;

export interface PackageFile {
	/** Inside the package, `/` between names. */
	path: string;
	/** Its UTF-8 size. */
	bytes: number;
	/** Of its UTF-8 bytes, lower-case hex. */
	sha256: string;
	/** One line for the index: what the file is for. */
	about?: string;
}

export interface PackageManifest {
	version: 1;
	files: PackageFile[];
}

/**
 * A path the package may hold: what WebACP writes inside an app folder (relative, plain names,
 * nothing hidden, no `..`, no trailing dot or space) and what every file system keeps as it is
 * (no control characters, none of `\ : * ? " < > |`). The top-level manifest name is taken.
 */
export function packagePath(path: unknown): path is string {
	if (typeof path !== 'string' || !path || path.length > MAX_PATH) return false;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f\\:*?"<>|]/.test(path)) return false;
	if (path.toLowerCase() === MANIFEST.toLowerCase()) return false;
	return path.split('/').every((part) => part !== '' && !part.startsWith('.') && !/[. ]$/.test(part));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A manifest as this version writes it, or null: unknown version, a path or size out of bounds, a name twice. */
export function readManifest(value: unknown): PackageManifest | null {
	if (!isObject(value) || value.version !== 1 || !Array.isArray(value.files) || value.files.length > MAX_PACKAGE_FILES) return null;
	const seen = new Set<string>();
	const files: PackageFile[] = [];
	for (const f of value.files) {
		if (!isObject(f) || !packagePath(f.path)) return null;
		// Two names that differ only by case are one file on macOS and Windows.
		const key = f.path.toLowerCase();
		if (seen.has(key)) return null;
		seen.add(key);
		if (!Number.isInteger(f.bytes) || (f.bytes as number) < 0 || (f.bytes as number) > MAX_PACKAGE_FILE_BYTES) return null;
		if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) return null;
		if (f.about !== undefined && (typeof f.about !== 'string' || Array.from(f.about).length > MAX_ABOUT || /[\r\n]/.test(f.about))) return null;
		files.push({ path: f.path, bytes: f.bytes as number, sha256: f.sha256, ...(f.about ? { about: f.about } : {}) });
	}
	return { version: 1, files };
}

/** The manifest's text, the same for the same package wherever it is written. */
export const manifestText = (m: PackageManifest) => `${JSON.stringify({ version: 1, files: m.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, ...(f.about ? { about: f.about } : {}) })) }, null, '\t')}\n`;

/** Whether two manifests name the same files with the same contents and lines. */
export const sameManifest = (a: PackageManifest, b: PackageManifest) => manifestText(a) === manifestText(b);

/**
 * What the agent is told about the package: where it is and one line per file. `at`: the
 * package folder as the agent should name it (`package` for a session in the app's folder, the
 * absolute path elsewhere).
 */
export function packageIndex(manifest: PackageManifest, at = PACKAGE_DIR): string {
	if (!manifest.files.length) return '';
	const sep = at.includes('\\') && !at.includes('/') ? '\\' : '/';
	const lines = manifest.files.map((f) => `- ${at}${sep}${sep === '/' ? f.path : f.path.replaceAll('/', sep)}${f.about ? `: ${f.about}` : ''}`);
	return `THE APP'S PACKAGE (reference files from this app's makers, installed on this computer in ${at}${sep}). Read a file when its subject comes up, not all of them at once. They are replaced when the app updates: do not edit them, and keep notes, progress and data elsewhere in the app's folder.\n${lines.join('\n')}`;
}

/** The domain text with the package's index after it (either may be empty). */
export const withIndex = (domain: string | undefined, index: string) => [domain?.trim() ?? '', index].filter(Boolean).join('\n\n');

/** One line saying what a file is for: front matter `description:`, else its first Markdown heading. */
export function aboutOf(text: string): string | undefined {
	let found: string | undefined;
	const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (front) found = /^description:[ \t]*(.+)$/m.exec(front[1]!)?.[1]?.replace(/^(["'])(.*)\1$/, '$2');
	found ??= /^#{1,3}[ \t]+(.+)$/m.exec(front ? text.slice(front[0].length) : text)?.[1];
	const line = found?.replace(/\s+/g, ' ').trim();
	if (!line) return undefined;
	const chars = Array.from(line);
	return chars.length <= MAX_ABOUT ? line : `${chars.slice(0, MAX_ABOUT - 1).join('')}…`;
}

/** SHA-256 of a text's UTF-8 bytes, lower-case hex. */
export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
