// What the engine itself says to the person (notices, outcomes, notifications),
// in English and Simplified Chinese. Never agent text; placeholders are filled
// with `fill`, and results go into textContent only.
import type { TOOL_NAMES } from './tool-names.ts';

type ToolName = (typeof TOOL_NAMES)[number];

const en = {
	conversation: 'A conversation',
	voiceMessage: 'Voice message',
	recordedTitle: 'Conversation',
	agentWantsToAct: 'The agent wants to act',
	notConnected: 'Not connected to your computer.',
	chooseProjectFirst: 'Choose a project first.',
	deviceOffline: 'Your computer is offline: run `webacp up` on it.',
	stopped: 'Stopped.',
	stoppedBecause: 'Stopped: {reason}',
	tidying: 'Tidying up the conversation…',
	tidyingAuto: 'Tidying up the conversation (it reached {percent} of the agent\'s context)…',
	tidied: 'Tidied up: {before} → {after} of the agent\'s context.',
	handoverAsking: 'Asking the agent for a short hand-over…',
	handoverFailed: 'The agent did not write a hand-over; this conversation goes on here.',
	continuedFrom: 'Continued from “{title}”: the agent gets a short hand-over with your next message.',
	continuedIn: 'Continued in a new conversation.',
	exited: '{agent} exited (code {code})',
	endedMeanwhile: 'The agent on {device} had ended meanwhile: your next message starts a new session.',
	reopenFailed: 'The earlier session could not be reopened: this message starts a new one.',
	reopenShowFailed: 'This conversation could not be reopened on your computer.',
	notOnDevice: 'That conversation is not on this computer yet (or it has not synced).',
	nowWith: 'Now with {agent}.',
	nowBare: 'From your next message on, {agent} starts again without what is installed for it on your computer (instruction files, skills, plugins, hooks, MCP servers). It is given the conversation so far.',
	pickedUp: 'Picked up {agent} where you left it. What it wrote meanwhile follows.',
	readRecordFailed: 'Could not read this conversation from your computer: {error}',
	updateFailed: 'Could not update webacp on {device}: {error}',
	fileOffline: 'Your computer is not connected, so the file cannot be opened.',
	fileUpdate: 'Update webacp on your computer to open files.',
	lockRoots: 'This computer does not let pages change its shared folders.',
	microphone: 'Microphone: {error}',
	micBlocked: 'This page may not use the microphone',
	micMissing: 'No microphone found',
	micBusy: 'Another app is using the microphone',
	recordingFailed: 'Could not use the recording: {error}',
	pairDeclined: 'The pairing was declined on the computer.',
	pairExpired: 'The code expired. Try again.',
	pairKeyMismatch: "The computer's key does not match its id: pairing refused.",
	pairNoKey: "The relay did not send the computer's key: update webacp on it and pair again.",
	pairDeviceOutdated: "That computer's webacp is older than this page's pairing check: run `webacp update` there, then pair again.",
	pairChanged: "Something between this page and the computer changed the computer's key during the check. Nothing was added; try again, and if it happens again, do not use this relay.",
	needsKey: '{device} was paired before this page kept its key, and every connection is encrypted now: pair it again.',
	speechOffline: 'The computer is not connected.',
	relayUnreachable: 'Could not reach the relay ({relay}). Check the network, then try again.',
	revoked: '{device} no longer accepts this browser: its pairing was removed on that computer. Connect it again to go on.',
	relayNotAllowed: 'This app does not connect through {relay}. Use an invitation for {allowed}, or a pairing code.',
	// permission outcomes
	cancelled: 'Cancelled',
	noAnswerReload: 'No answer (the page was reloaded)',
	expired: 'No answer in 5 minutes: cancelled',
	allowedForVoice: '{option} · allowed automatically (voice conversation)',
	// device cards
	deviceExpired: 'Expired',
	cancelledByAgent: 'Cancelled by the agent',
	declined: 'Declined',
	photoSent: 'Photo sent',
	filesSent: '{n} file(s) sent',
	opened: 'Opened',
	scanned: 'Scanned',
	scanClosed: 'Closed without a code',
	// ui_ask
	submit: 'Send',
	skip: 'Skip',
	answered: 'Answered',
	skipped: 'Skipped',
	yes: 'Yes',
	no: 'No',
	// toasts
	notifyOn: 'Notifications are on: you will hear about a conversation that needs you while you are elsewhere.',
	notifyBlocked: 'Notifications are blocked in this browser. The list still marks a conversation that waits.',
	notifyUnsupported: 'This browser cannot show notifications. The list marks a conversation that waits instead.',
	clipboardByAgent: 'Copied to your clipboard by the agent.',
	// scheduled tasks (tasks.ts): how a run ended, when the agent left no words of its own
	taskDone: 'Done.',
	taskNeedsYou: 'It needs you to go on.',
	taskFailed: 'It did not finish.',
	taskResult: '{title}: {result}',
	taskResultAway: 'While you were away, {title}: {result}',
	taskResultsAway: '{n} scheduled tasks ran while you were away. Their results are marked in your list.',
	// the question a task tool asks the person (task-tools.ts)
	taskAskTitle: 'Schedule “{title}”?',
	taskAskChange: 'Change the schedule of “{title}”?',
	taskAskMessage: '**{when}**, on {computer}, also while this page is closed. Each run starts your agent with this request and nobody to ask: the computer refuses whatever it asks permission for, except files in this app\'s folder, and where it can it starts the agent without your own allow rules, commands and network (each result says if it could not).\n\n> {prompt}',
	taskAskYes: 'Schedule it',
	taskAskNo: 'Not now',
	taskAskRemoveTitle: 'Stop “{title}”?',
	taskAskRemoveMessage: 'It will no longer run on {computer}. What it wrote so far stays.',
	taskAskRemoveYes: 'Stop it',
	thisComputer: 'your computer',
	speechFailed: 'Speech on the computer failed: {error}',
	voiceLoadFailed: 'Reading aloud could not start (its code did not load): {error}',
	noVoice: 'No voice is available in this browser to read this aloud.',
	voiceConversationUnavailable: 'A voice conversation needs speech recognition, and WebACP on {computer} no longer has it (since 0.7). Voice messages still work: the agent transcribes each one on your computer.',
	approved: 'Approved: the agent applies it in your next conversation here.',
	declinedProposal: 'Declined.',
	// notifications ("a conversation needs you")
	waitsForAnswer: 'A question waits for your answer',
	wantsCamera: 'Wants to use your camera',
	wantsFiles: 'Asks you to choose files',
	wantsLink: 'Wants to open a link',
	wantsScan: 'Wants to scan a code',
	// history groups
	today: 'Today',
	week: 'Previous 7 days',
	older: 'Older',
	// page tools, as the person sees them (the agent gets each tool's own English description)
	groupInterface: 'In the conversation',
	groupInterfaceNote: 'Screens, questions and notices the agent can show you here.',
	groupDevice: 'This device',
	groupDeviceNote: 'The phone or computer you are using now. For anything private, your browser asks you first.',
	groupSchedule: 'Scheduled tasks',
	groupScheduleNote: 'Work your computer does by the clock, also while this page is closed. The agent can only propose one: you decide.',
	logPermission: 'Permission',
	tools: {
		ui_render: 'Show interactive screens',
		ui_patch: 'Update a screen',
		ui_get: 'Read what a screen shows',
		ui_guide: 'Look up what this page can show',
		ui_ask: 'Ask you a question',
		ui_toast: 'Show a short notice',
		set_conversation_title: 'Name this conversation',
		device_info: 'Read device info',
		get_location: 'Use your location',
		clipboard_read: 'Read the clipboard',
		clipboard_write: 'Copy to the clipboard',
		notify: 'Send a notification',
		take_photo: 'Take a photo',
		pick_files: 'Ask you to choose files',
		speak: 'Read text aloud',
		open_url: 'Open a link',
		scan_code: 'Scan a code',
		schedule_task: 'Schedule a task (asks you first)',
		list_tasks: 'See the scheduled tasks',
		remove_task: 'Stop a scheduled task (asks you first)',
	} satisfies Record<ToolName, string>,
	// ---- several browsers on one agent (the unreleased `terminals` patch, in no release), accounts (WebACP 0.4+)
	anotherBrowser: 'another browser',
	answeredOn: '{answer} · in {device}',
	answeredOnShort: 'Answered in {device}',
	askWaiting: 'Waiting for an answer in the browser it was asked in.',
	askClosed: 'Answered in another browser.',
	detachedFailed: 'This browser could not keep up with the agent and could not join it again. Your next message reopens the conversation.',
	upgradeRequired: 'Your WebACP free week has ended: connecting to computers signed in to WebACP needs a WebACP membership.',
	computerWeekOver: 'This computer’s free WebACP week has ended.',
};

export type ChatStrings = typeof en;

let zh: ChatStrings | null = null;

/** ./strings-zh.ts registers itself here when it is loaded (src/i18n/i18n.ts loadLanguage). */
export function useChatZh(table: ChatStrings): void {
	zh = table;
}

/** The engine's strings: Chinese once ./strings-zh.ts is loaded, else English. */
export const chatStrings = (lang: 'en' | 'zh' = 'en'): ChatStrings => (lang === 'zh' && zh ? zh : en);

/** Han, kana, CJK and full-width punctuation. */
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/;
const wide = (ch: string | undefined) => ch !== undefined && CJK.test(ch);

/** Fills `{name}` placeholders. The space beside a placeholder is dropped where
 * Chinese meets Chinese: "已与 {name} 配对" with "你的电脑" → "已与你的电脑配对"
 * (Latin values keep their spaces: "已与 my-mac 配对"). */
export const fill = (template: string, values: Record<string, string | number>) =>
	template.replace(/( ?)\{(\w+)\}( ?)/g, (all, before: string, key: string, after: string, at: number) => {
		if (!Object.hasOwn(values, key)) return all;
		const value = String(values[key]);
		const lead = before && wide(template[at - 1]) && wide(value[0]) ? '' : before;
		const trail = after && wide(template[at + all.length]) && wide(value.at(-1)) ? '' : after;
		return lead + value + trail;
	});
