// Voice is an input mode. Permission requests still need the person's explicit choice.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NO_REPLY } from '../../../clients/ts/rpc.ts';
import { Permissions, orderedOptions } from '../../src/lib/demo/chat/permissions.ts';

import { Speech } from '../../src/lib/demo/chat/speech.ts';
import { Mic } from '../../src/lib/demo/voice/voice.ts';

test('permission to use the microphone arrives after the recorder was closed', async (t) => {
	const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	t.after(() => old ? Object.defineProperty(globalThis, 'navigator', old) : delete globalThis.navigator);
	let grant;
	let stops = 0;
	const getUserMedia = () => new Promise((resolve) => { grant = resolve; });
	Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia } } });
	const mic = new Mic();
	const opening = mic.open();
	mic.close();
	grant({ getTracks: () => [{ stop: () => stops++ }] });
	assert.equal(await opening, false);
	assert.equal(mic.stream, null);
	mic.close();
	assert.equal(stops, 1);
});

const once = { optionId: 'once', name: 'Allow once', kind: 'allow_once' };
const always = { optionId: 'always', name: 'Always allow', kind: 'allow_always' };
const reject = { optionId: 'no', name: 'No', kind: 'reject_once' };

function setup() {
	const spoken = [];
	const chat = {
		items: [], voiceMode: false,
		turns: { closeThought() {} },
		speaker: { stop() {}, unlock() {}, say: (sentence) => spoken.push(sentence) },
		get waitingPermissions() { return this.items.filter((i) => i.kind === 'permission' && !i.answer); }
	};
	chat.hub = { current: chat };
	const permissions = chat.permissions = new Permissions(chat);
	const speech = new Speech(chat);
	const ask = (id, options) => permissions.request({ toolCall: { title: 'Write notes' }, options }, id);
	return { chat, speech, permissions, ask, spoken };
}

test('entering or leaving voice never answers an existing permission card', async () => {
	const { chat, speech, permissions, ask } = setup();
	const pending = ask(0, [once, always, reject]);
	speech.setVoiceMode(true);
	assert.equal(chat.waitingPermissions.length, 1);
	speech.setVoiceMode(false);
	assert.equal(chat.waitingPermissions.length, 1);
	permissions.answer(chat.items[0], 'no');
	assert.deepEqual(await pending, { outcome: { outcome: 'selected', optionId: 'no' } });
	assert.equal(chat.items[0].answer, 'No');
});

test('voice never chooses the first or persistent option, and replies can still be read aloud', async () => {
	const { chat, speech, permissions, ask, spoken } = setup();
	speech.setVoiceMode(true);
	const a = ask(1, [always, reject]);
	const b = ask(2, [reject, once]);
	assert.equal(chat.waitingPermissions.length, 2);
	permissions.answer(chat.items[0], 'once'); // not an option on this card
	assert.equal(chat.waitingPermissions.length, 2);
	permissions.answer(chat.items[0], 'no');
	permissions.answer(chat.items[1], 'once');
	assert.deepEqual(await a, { outcome: { outcome: 'selected', optionId: 'no' } });
	assert.deepEqual(await b, { outcome: { outcome: 'selected', optionId: 'once' } });
	chat.items.push({ kind: 'agent', text: 'Ready.' });
	speech.speakStream(true);
	assert.deepEqual(spoken, ['Ready.']);
});

test('cancelling a voice turn declines all pending requests without selecting an option', async () => {
	const { chat, speech, permissions, ask } = setup();
	speech.setVoiceMode(true);
	const pending = [ask(1, [always]), ask('2', [reject])];
	permissions.drop();
	for (const response of await Promise.all(pending)) assert.deepEqual(response, { outcome: { outcome: 'cancelled' } });
	assert.equal(chat.waitingPermissions.length, 0);
});

test('expiry and remote answers close the right card, and a late click cannot answer a reused id', async () => {
	const { chat, permissions, ask } = setup();
	const first = ask(0, [always]);
	const old = chat.items[0];
	permissions.expire(0);
	assert.equal(await first, NO_REPLY);
	const second = ask(0, [always, reject]);
	permissions.answer(old, 'always');
	assert.equal(chat.waitingPermissions.length, 1);
	permissions.expire(0, 'Answered on another page');
	assert.equal(await second, NO_REPLY);
	assert.match(old.answer, /cancelled/);
	assert.equal(chat.items[1].answer, 'Answered on another page');
});

test('turbo mode auto-approves incoming and waiting permission requests safely (never reject)', async () => {
	const { chat, permissions, ask } = setup();
	const pending = ask(10, [always, once, reject]);
	assert.equal(chat.waitingPermissions.length, 1);

	// Switching to turbo approves waiting requests with allow_once (never allow_always or reject).
	chat.modes = { current: 'turbo', available: [{ id: 'default', name: 'Default' }, { id: 'turbo', name: 'Turbo' }] };
	permissions.approveAllWaiting();
	assert.deepEqual(await pending, { outcome: { outcome: 'selected', optionId: 'once' } });
	assert.equal(chat.items[0].answer, 'Allow once');
	assert.equal(chat.waitingPermissions.length, 0);

	// Incoming permission requests while turbo is active resolve immediately.
	const autoResult = await ask(11, [reject, always, once]);
	assert.deepEqual(autoResult, { outcome: { outcome: 'selected', optionId: 'once' } });
	assert.equal(chat.items[1].answer, 'Allow once');
	assert.equal(chat.items[1].auto, true);
	assert.equal(chat.waitingPermissions.length, 0);

	// If device policy denies turbo, permission requests stay manual.
	chat.agent = { deniedModes: ['turbo'] };
	const blocked = ask(12, [once, reject]);
	assert.equal(chat.waitingPermissions.length, 1);
	permissions.answer(chat.items[2], 'no');
	assert.deepEqual(await blocked, { outcome: { outcome: 'selected', optionId: 'no' } });
});

test('options are shown and numbered allow, reject, then a lasting allow, whatever the agent sent', () => {
	// Claude Code's order: key 1 must not grant it for good.
	const sent = [
		{ optionId: 'always', kind: 'allow_always', name: 'Always Allow' },
		{ optionId: 'allow', kind: 'allow_once', name: 'Allow' },
		{ optionId: 'reject', kind: 'reject_once', name: 'Reject' }
	];
	assert.deepEqual(orderedOptions(sent).map((o) => o.optionId), ['allow', 'reject', 'always']);
	// Already in that order, or two of a kind: unchanged.
	const two = [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'b' }, { optionId: 'n', kind: 'reject_once' }, { optionId: 'nn', kind: 'reject_always' }];
	assert.deepEqual(orderedOptions(two).map((o) => o.optionId), ['a', 'b', 'n', 'nn']);
	assert.deepEqual(orderedOptions(undefined), []);
});
