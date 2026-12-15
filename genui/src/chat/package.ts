import { MANIFEST, MAX_PACKAGE_FILE_BYTES, PACKAGE_DIR, type PackageManifest, manifestText, readManifest, sameManifest, sha256Hex } from '../app/package.ts';
import { atLeast } from './util.ts';

// Installing the app's package on the person's computer (../app/package.ts says what it is).
//
// The computer is the source of truth: `package/MANIFEST.json` in the app's folder says which
// files, with which contents, are installed there. The page reads it once per page load, writes
// the files that differ from the site's manifest (`_webacp/workspace/write`, WebACP 0.8+: whole
// files, over what is there) and the manifest last. Nothing is kept in the browser: another
// browser, or the same one after the folder was cleared, sees the same thing.
//
// What this cannot do: remove a file a newer package no longer has (WebACP has no delete for
// apps). It stays in the folder, out of the manifest and out of the index the agent is given.

/** The first WebACP where an app writes over a file of its folder (`_webacp/workspace/write`). */
export const PACKAGE_SINCE = '0.8.0';

/** Where the site's package comes from (main.ts: fetches under the app directory). */
export interface PackageSource {
	/** The site's `MANIFEST.json`, parsed. */
	manifest(): Promise<unknown>;
	/** One file's text. */
	file(path: string): Promise<string>;
}

export interface InstalledPackage {
	/** What `package/` on the computer holds now. */
	manifest: PackageManifest;
	/** The package folder on the computer, absolute. */
	folder: string;
	/** True when it is the site's current package; false when an update did not go through and the older one stays. */
	current: boolean;
}

type Request = (method: string, params?: unknown) => Promise<unknown>;

/** A path under a folder of the computer, with the separator that folder uses. */
const under = (folder: string, path: string) => {
	const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
	return `${folder.replace(/[\\/]+$/, '')}${sep}${sep === '/' ? path : path.replaceAll('/', sep)}`;
};

/**
 * Bring the computer's `package/` to the site's package; what is installed there afterwards, or
 * null when nothing is (a device before 0.8 or without app folders, no package, a refusal).
 * Never throws. A file whose text does not match the manifest (a site caught between two
 * deploys) stops the update before anything of it is declared: the computer's manifest is
 * written last, so the next page load tries again.
 */
export async function installPackage(request: Request, info: { version: string; workspace?: string | null } | null, source: PackageSource): Promise<InstalledPackage | null> {
	if (!info || !('workspace' in info) || !atLeast(info.version, PACKAGE_SINCE)) return null;
	let wanted: PackageManifest | null;
	try {
		wanted = readManifest(await source.manifest());
	} catch {
		wanted = null;
	}
	if (!wanted) return null;

	let home = info.workspace ?? null;
	try {
		// No folder yet (the person works elsewhere): the device makes it.
		if (!home) home = String(((await request('_webacp/workspace')) as { path?: unknown })?.path ?? '') || null;
	} catch {
		home = null;
	}
	if (!home) return null;
	const folder = under(home, PACKAGE_DIR);

	let have: PackageManifest | null = null;
	try {
		const read = (await request('_webacp/file/read', { path: under(folder, MANIFEST), preview: true })) as { text?: unknown };
		have = typeof read?.text === 'string' ? readManifest(JSON.parse(read.text)) : null;
	} catch {
		// Not installed, or not readable as a manifest: everything is written.
	}
	if (have && sameManifest(have, wanted)) return { manifest: have, folder, current: true };
	const older = have ? { manifest: have, folder, current: false } : null;

	try {
		const there = new Map(have?.files.map((f) => [f.path, f.sha256]));
		for (const file of wanted.files) {
			if (there.get(file.path) === file.sha256) continue;
			const text = await source.file(file.path);
			if (new TextEncoder().encode(text).length !== file.bytes || file.bytes > MAX_PACKAGE_FILE_BYTES || (await sha256Hex(text)) !== file.sha256) return older;
			await request('_webacp/workspace/write', { path: `${PACKAGE_DIR}/${file.path}`, content: text });
		}
		await request('_webacp/workspace/write', { path: `${PACKAGE_DIR}/${MANIFEST}`, content: manifestText(wanted) });
		return { manifest: wanted, folder, current: true };
	} catch {
		return older;
	}
}
