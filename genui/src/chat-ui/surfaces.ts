// The page's lazily loaded surfaces that several views open (./lazy.ts): the Lumen
// "show as a code" dialog, the conversation's options and the folder picker.
import type { Conversation } from '../chat/types.ts';
import type { Ctx } from './context.ts';
import { lazy } from './lazy.ts';

const lumen = lazy(() => import('./lumen.ts'));
const options = lazy(() => import('./options.ts'));
const folders = lazy(() => import('./folders.ts'));

/** "Show as a code": `file()` (null: nothing to show) played as a Lumen Code; `trigger` is the button. */
export function showAsCode(ctx: Ctx, trigger: HTMLElement, file: () => { name: string; bytes: Uint8Array } | null): void {
	lumen.open(ctx, trigger, (m) => {
		const f = file();
		if (f) m.openLumenDialog(ctx, f);
	});
}

/** A "show as a code" button: its dialog's code starts loading when the pointer comes near. */
export const warmShowAsCode = (el: HTMLElement) => lumen.warm(el);

/** The conversation's options (behind the composer's options button). */
export function openOptions(ctx: Ctx, c: Conversation, anchor: HTMLButtonElement): void {
	options.open(ctx, anchor, (m) => m.openOptions(ctx, c, anchor));
}

/** The open options panel, if any (null while its code was never loaded). */
export const openOptionsPanel = () => options.now()?.openOptionsPanel() ?? null;

/** The options button: its panel's code starts loading when the pointer comes near. */
export const warmOptions = (el: HTMLElement) => options.warm(el);

/** The folder picker, anchored to the options button. */
export function openFolderPicker(ctx: Ctx, c: Conversation, anchor: HTMLElement): void {
	folders.open(ctx, anchor, (m) => m.openFolderPicker(ctx, c, anchor));
}

/** The open folder picker, if any (null while its code was never loaded). */
export const openFolderPanel = () => folders.now()?.openFolderPanel() ?? null;

/** Starts loading the folder picker (the options panel shows its row). */
export const warmFolders = () => void folders.load().catch(() => {});
