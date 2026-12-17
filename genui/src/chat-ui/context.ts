// What every view of the chat page gets: the engine, the strings, the config,
// and a few page-wide services (toasts, the trusted confirm, the image viewer,
// the composer). Built once by app.ts; views never reach for globals.
import type { Account } from '../account/account.ts';
import type { Capability } from '../core/actions.ts';
import type { Conversation, Hub } from '../chat/types.ts';
import type { LoadedApp } from '../app/config.ts';
import type { Strings } from '../i18n/i18n.ts';
import type { ReadonlySignal, Signal } from '../signal.ts';
import type { AppearanceMode } from '../styles/theme.ts';

export type LanguagePref = 'auto' | 'en' | 'zh';

/** Shared between the app constructor and its views. */
export interface ChatInputs {
	hub: Hub;
	s: Strings;
	lang: 'en' | 'zh';
	app: LoadedApp;
	account: Account | null;
	/** The app's trusted capabilities (also for inline ```genui blocks in agent text). */
	capabilities: Record<string, Capability>;
	/** Bumped whenever `mountUi` made a block element (a `ui` item may arrive before it). */
	uiMounts: ReadonlySignal<number>;
	/** `hub.start()` has finished (before that, an unpaired page is not yet known to be unpaired). */
	started: ReadonlySignal<boolean>;
	appearance: Signal<AppearanceMode>;
	setAppearance(mode: AppearanceMode): void;
	language: LanguagePref;
	setLanguage(pref: LanguagePref): void;
	toast(text: string, tone?: string): void;
}

export interface Ctx extends ChatInputs {
	/** A trusted confirmation (our dialog, our words). */
	confirm(message: string, options?: { ok?: string; danger?: boolean; title?: string }): Promise<boolean>;
	/** Opens an image full screen (seam: the zoom/pan viewer replaces viewer.ts). `trigger`:
	 * the element clicked (busy while the viewer's code loads). */
	openImage(src: string, alt: string, trigger?: HTMLElement): void;
	/** Opens a preview dialog for non-image attachments (PDF, text, audio, video, binary). */
	openAttachment(att: import('./viewer.ts').PreviewAttachment, trigger?: HTMLElement): void;
	/** Puts text in the composer (never sends) and focuses it. */
	fill(text: string): void;
	focusComposer(): void;
	openSettings(trigger?: HTMLElement): void;
	/** Starts loading a lazily loaded surface when the pointer comes near `el` (./lazy.ts). */
	warm(el: HTMLElement, what: 'settings' | 'viewer'): void;
	/** Narrow screens: close the drawer after a pick. */
	picked(): void;
	/** The agent's display name in the current conversation ("The agent" when unknown). */
	agentName(c?: Conversation): string;
	/** Bring the latest message containing `text` into view in the conversation on screen. */
	reveal(text: string): void;
}
