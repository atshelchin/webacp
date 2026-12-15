// Page strings (never agent text) in English and Simplified Chinese: the chat
// page, the account gate, and the scanner / codes package (scan*, lumen*, qr*).
// The Chinese table is ./i18n-zh.ts, a chunk loaded only for a page in Chinese; English
// strings only lazily loaded views read are in ./i18n-more.ts.
// `{name}` placeholders are filled by `t()`; results go into textContent only;
// `backticks` mark inline code where a view renders them (withCode).
import { fill } from '../chat/strings.ts';
import type { MoreStrings } from './i18n-more.ts';

const en = {
	startFailed: 'This app could not start',
	configProblems: 'Its configuration has problems:',
	copy: 'Copy',
	copied: 'Copied',
	cancel: 'Cancel',
	ok: 'Continue',
	close: 'Close',
	confirm: 'Please confirm',
	dismiss: 'Dismiss',
	retry: 'Retry',
	lazyFailed: 'This could not be loaded. Check the connection and try again.',
	// ---- the page frame
	mainLabel: 'Conversation',
	toggleSidebar: 'Toggle the sidebar',
	closeSidebar: 'Close the sidebar',
	skipToComposer: 'Skip to the message box',
	// ---- sidebar
	sidebar: 'Conversations and settings',
	newChat: 'New chat',
	search: 'Search',
	searchLabel: 'Search conversations',
	searchPlaceholder: 'Search conversations',
	searchNone: 'Nothing found.',
	historyLabel: 'Conversations',
	historyEmpty: 'Your conversations with this computer show up here. Click one to reopen it.',
	historyLoading: 'Loading conversations',
	historySyncing: 'Syncing with {computer}…',
	rename: 'Rename',
	renameLabel: 'Conversation title',
	remove: 'Remove from the list',
	removeHint: 'Removes it from this list. Your computer keeps its record of it.',
	removed: 'Removed from the list. Your computer keeps its record.',
	liveWaiting: 'Waiting for you',
	liveBusy: 'Working',
	liveLive: 'Running',
	liveUnseen: 'A scheduled task finished: not opened yet',
	keptInApp: 'Kept in the app’s folder on your computer',
	computerLabel: 'Computer',
	switchComputer: 'Switch computer',
	offlineShort: 'offline',
	onlineShort: 'online',
	addComputer: 'Add a computer',
	settings: 'Settings',
	scanQr: 'Scan a QR code',
	scanNotInvite: 'This QR code is not a webacp invitation. Put its text in your message?',
	scanPutIn: 'Put in message',
	scanQrTitle: 'Scanned text',
	// ---- header
	agentLabel: 'Agent',
	agentChoose: 'Choose the agent',
	notInstalled: 'not installed',
	loadingAgents: 'Loading agents…',
	statOnline: 'Online',
	statOffline: 'Your computer is offline',
	statReconnecting: 'Reconnecting…',
	statConnecting: 'Connecting…',
	statClosed: 'Not connected',
	statUpdating: 'Updating webacp…',
	statStarting: 'Starting {agent}…',
	statResuming: 'Taking {agent} back…',
	statSlow: 'Can’t reach {computer} yet · Retry',
	statWaiting: 'Waiting for you',
	statUnpaired: 'Not paired',
	statusOf: 'Your computer: {name}',
	reconnect: 'Reconnect',
	encrypted: 'Encrypted',
	notEncrypted: 'Not encrypted',
	encryptedHint: 'Only this page and your computer can read the messages; the relay forwards ciphertext.',
	notEncryptedHint: 'This connection is not end-to-end encrypted: the relay could read it.',
	// ---- empty state
	greeting: 'What should {agent} do?',
	yourAgent: 'your agent',
	yourComputer: 'your computer',
	theAgent: 'The agent',
	offlineTitle: 'Your computer is offline',
	offlineSub: 'On it, run `webacp up` (or `webacp service install` to keep it shared).',
	worksIn: 'It works in {folder} on {computer} and asks before it acts.',
	worksInApp: 'It works in this app’s own folder on {computer} and asks before it acts.',
	suggestions: 'Suggestions',
	reassure: 'Runs on your computer. The agent asks before commands and file changes; you answer here.',
	parked: '{agent} is still running on {computer}: you left it {seconds} s ago.',
	pickUp: 'Pick it up',
	checkNotice: 'Paired with {name}, check code {code}. Everything between this page and it is encrypted end to end.',
	// ---- thread
	threadLabel: 'Messages',
	thinking: 'Thinking…',
	thoughtFor: 'Thought for {n}s',
	copyReply: 'Copy',
	readAloud: 'Read aloud',
	stopReading: 'Stop reading',
	jumpLatest: 'Jump to the latest',
	threadLoading: 'Loading the conversation',
	loadingLocal: 'Opening this conversation…',
	loadingFrom: 'Loading this conversation from {computer}…',
	loadingRead: '{count} entries read',
	loadingSlow: '{computer} is taking a while to answer.',
	loadFailed: 'This conversation could not be loaded',
	offlineLocal: 'Your computer is offline — showing what this browser has.',
	offlineNothing: 'Your computer is offline, and this browser keeps no copy of this conversation.',
	earlier: 'Show earlier messages',
	working: 'Working…',
	starting: 'Starting {agent}…',
	updatingOn: 'Updating webacp on {computer}…',
	voiceMessage: 'Voice message · {time}',
	voiceTranscribing: 'Transcribing…',
	voiceToAgent: 'The agent transcribes this on your computer.',
	otherVoices: 'Other voices were left out.',
	pastedText: 'Pasted text · {n} lines',
	viewImage: 'View {name}',
	imageLabel: 'Image',
	toolInput: 'Input',
	toolOutput: 'Output',
	toolTerminal: 'Terminal',
	toolTerminalNote: 'The agent runs this in a terminal on your computer; its output is shown there.',
	toolRunning: 'Running',
	toolDone: 'Done',
	toolFailed: 'Failed',
	toolStopped: 'Stopped (did not finish)',
	pageTool: 'Page tool',
	ownRender: 'Showed an interface',
	ownPatch: 'Updated the interface',
	ownGet: 'Read the interface',
	ownGuide: 'Read the interface guide',
	ownTitle: 'Named this conversation',
	diffNew: 'new file',
	diffMore: '{n} unchanged lines',
	plan: 'Plan · {done} of {total} done',
	permWants: '{agent} wants to',
	permDetail: 'Details',
	permChose: 'You chose',
	permExpires: 'Answer within {time}, or it is cancelled.',
	permKeys: 'Press 1–{n} to choose.',
	fileShowAll: 'Show all {n} lines',
	fileCollapse: 'Collapse',
	updateUnix: 'macOS / Linux',
	updateWindows: 'Windows',
	actionBy: 'Your action',
	originGo: 'Show the block',
	originStep: '1 step',
	originSteps: '{n} steps',
	originTurns: '{n}×',
	deviceCamera: '{agent} wants a photo from your camera',
	deviceFiles: '{agent} asks you to choose files',
	deviceOpen: '{agent} wants to open a link',
	deviceScan: '{agent} wants to scan a code',
	takePhoto: 'Take photo',
	startCamera: 'Turn on the camera',
	cameraFailed: 'The camera could not be started: {error}',
	uiFailed: 'This interface could not be shown.',
	// ---- composer
	messageLabel: 'Message',
	placeholder: 'Message {agent}',
	placeholderOffline: 'Your computer is offline',
	placeholderUnpaired: 'Connect your computer to start',
	attach: 'Attach images or files',
	dropFiles: 'Drop files to attach',
	removeAttachment: 'Remove {name}',
	kindText: 'Text',
	kindFile: 'File',
	kindImage: 'Image',
	send: 'Send',
	sendQueued: 'Send when {agent} is done',
	stop: 'Stop',
	record: 'Record a voice message',
	voiceConversation: 'Voice conversation',
	recording: 'Recording',
	queuedLabel: 'Waiting to be sent',
	queuedNote: 'Sent when {agent} finishes this turn.',
	queuedStarting: 'Sent as soon as {agent} is ready.',
	contextLong: 'This conversation is getting long: {percent} of the agent’s context.',
	contextFull: 'This conversation is nearly full: {percent} of the agent’s context. Answers get slower and less precise from here.',
	contextEstimate: 'about {percent} of the agent’s context (estimated)',
	contextEstimateFull: 'This conversation is nearly full: about {percent} of the agent’s context (estimated).',
	tidyUp: 'Tidy up the conversation',
	tidyUpHint: 'The agent summarises the conversation so far and goes on with the summary',
	continueFresh: 'Continue in a fresh conversation',
	continueFreshHint: 'The agent writes a short hand-over; a new conversation starts from it',
	queuedOffline: 'Sent when {computer} is connected.',
	sendNow: 'Send now',
	sendNowHint: 'Stop the agent’s turn and send this now',
	unqueue: 'Remove',
	queuedVoice: 'Voice message · {time}',
	folderChip: 'Folder',
	appData: 'App data',
	recentFolders: 'Recent',
	permissionMode: 'Permission mode',
	conversationOptions: 'Conversation options',
	optionModel: 'Model',
	optionEffort: 'Thinking effort',
	optionPermissions: 'Permissions',
	permissionsNoAsk: 'Acts without asking: {mode}',
	files: 'Files',
	camera: 'Camera',
	options: 'Options',
	voicePlay: 'Play the voice message ({time})',
	voicePause: 'Pause the voice message',
	voiceNotKept: 'not kept',
	voiceNotKeptHint: 'The recording is not kept after a reload',
	// ---- part 2: device cards
	deviceCameraAbout: 'Nothing is captured until you press the shutter. The photo goes to the agent on your computer.',
	deviceFilesAbout: 'Only the files you choose go to the agent on your computer.',
	deviceLinkAbout: 'It opens in a new tab. Check the address first.',
	deviceScanAbout: 'Point the camera at a QR code or a Lumen Code. What it reads goes to the agent.',
	notNow: 'Not now',
	chooseFilesMore: 'Choose files…',
	chooseFileOne: 'Choose a file…',
	filesAccept: 'Accepts {types}',
	filesNone: 'No file chosen yet.',
	sendToAgent: 'Send to the agent',
	dontOpen: 'Don’t open',
	openNewTab: 'Open in a new tab',
	openScanner: 'Open the scanner',
	// ---- part 2: update and install cards
	updateNeed: '{why} need a newer webacp on {device} (it has {version}).',
	updateRunOnce: 'Run this once on it; from then on webacp updates itself:',
	updateNotices: 'This page notices when it is done.',
	updateDone: 'webacp on {device} is now {version} and keeps itself up to date. Send it again.',
	// ---- part 2: a file as a Lumen Code
	showAsCode: 'Show as a code',
	showAsCodeHint: 'Send it to another device through its camera (a Lumen Code)',
	// ---- part 2: the permission mode in the empty state
	worksInFree: 'It works in {folder} on {computer}. In “{mode}” mode it acts without asking.',
	worksInAppFree: 'It works in this app’s own folder on {computer}. In “{mode}” mode it acts without asking.',
	reassureFree: 'Runs on your computer. In “{mode}” mode the agent acts without asking; change it in the options.',
	appearance: 'Appearance',
	light: 'Light',
	language: 'Language',
	notifications: 'Notifications',
	relay: 'Relay',
	// ---- account
	signIn: 'Sign in',
	signOut: 'Sign out',
	signInFirst: 'Sign in first.',
	account: 'Account',
	accountMenu: 'Account: {address}, {plan}',
	sandbox: 'Sandbox',
	noPlan: 'No active plan',
	free: 'Free',
	planUntil: '{tier} · until {date}',
	lifetime: 'Lifetime access',
	plans: 'Plans',
	renewOrUpgrade: 'Renew or upgrade',
	gateSignIn: 'Sign in to continue',
	gateSignInText: 'Sign in with your wallet: one signature, no gas and no transaction. There is no password and no email.',
	gateChecking: 'Checking your membership…',
	gateCheckingSignIn: 'Checking your sign-in…',
	gateSlow: 'This is taking longer than usual',
	gateSlowText: 'The sign-in service is not answering yet.',
	signInMoved: 'Please sign in once more: you now sign in where your computer signs in to WebACP, so this page can reach it without a pairing code.',
	upgrade: 'Upgrade',
	owned: 'Owned',
	ruleSandbox: 'Sandbox: test USDC only, no real money.',
	pending: 'Payment received. Waiting for its confirmation on the chain; this page checks again by itself.',
	paid: 'Thank you! Your plan is active.',
	unknown: 'Your membership cannot be verified right now.',
	unknownText: 'The payment service is not reachable. Nothing is lost; try again in a moment.',
	tooLow: 'This needs a higher plan.',
	plansUnavailable: 'The plans cannot be loaded right now.',
	scanPreview: 'Camera preview',
	accountMismatch: 'This browser’s sign-in comes from {app}, but the relay trusts {relay}: sign in again to connect to your computers.',
	accountRevoked: 'This browser’s permission to use your computers was revoked. Sign in again to continue.',
	accountNeedsGrant: 'To connect, confirm once in your wallet that this browser may use your computers.',
	signInAgain: 'Confirm in your wallet',
	webacpUpgrade: 'Your WebACP free week has ended: connecting to computers signed in to WebACP needs a WebACP membership (separate from this app’s plan).',
	webacpUpgradeLink: 'Become a WebACP member',
	viaAccount: 'Signed in',
	viaPairing: 'Paired',
	terminalsCount: '{n} browsers',
	terminalsTitle: 'Open in: {list}',
	terminalThis: '{label} (this one)',
	fromDevice: 'from {device}',
	queuedShared: 'Waiting on {computer}: each runs when the turn before it ends.',
	queuedFrom: 'from {device}',
	parkedKeep: 'It stays ready for about {time} after you leave.',
	thisBrowser: 'This browser',
	usedAt: 'last used {time}',
	revokeBrowser: 'Revoke',
};

export type Strings = typeof en & MoreStrings;

/** ./i18n-more.ts adds the strings only lazily loaded views read (when one of them is loaded). */
export function useMore(more: MoreStrings): void {
	Object.assign(en, more);
}


let zh: Strings | null = null;

/** ./i18n-zh.ts registers itself here when it is loaded. */
export function useZh(table: Strings): void {
	zh = table;
}

/** The language a locale preference resolves to. */
export function langOf(locale: 'auto' | 'zh' | 'en', language = globalThis.navigator?.language ?? 'en'): 'zh' | 'en' {
	return locale === 'auto' ? (/^zh\b/i.test(language) ? 'zh' : 'en') : locale;
}

let zhLoading: Promise<typeof import('./i18n-zh.ts')> | null = null;

/** Loads the strings of `lang` (the entry carries English only; Chinese is a chunk that
 * src/app/boot.ts preloads when this browser showed Chinese last time). Chinese: its module,
 * for the labels it carries besides the tables. */
export function loadLanguage(lang: 'zh' | 'en'): Promise<typeof import('./i18n-zh.ts') | null> {
	if (lang !== 'zh') return Promise.resolve(null);
	zhLoading ??= import('./i18n-zh.ts').catch((e) => {
		zhLoading = null;
		throw e;
	});
	return zhLoading;
}

/** The page's strings for a locale: Chinese once loaded (loadLanguage), else English. */
export function pickStrings(locale: 'auto' | 'zh' | 'en', language = globalThis.navigator?.language ?? 'en'): { s: Strings; lang: 'zh' | 'en' } {
	const lang = langOf(locale, language);
	return { s: lang === 'zh' && zh ? zh : (en as Strings), lang };
}

/** Fills `{name}` placeholders (no space where an inserted Chinese phrase meets Chinese text). */
export function t(template: string, values: Record<string, string | number> = {}): string {
	return fill(template, values);
}
