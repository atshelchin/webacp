// Real input on the chat page in real Chrome: `bun tests/voice-run.ts [--shots <dir>]`.
// Runs tests/voice-browser.html (the app against the in-page fake device) in
// headless Chrome with a fake microphone (Chrome's capture device beeps) and
// drives it only with CDP input: Input.dispatchMouseEvent press → a few frames →
// release at an element's coordinates (never element.click()), and real keys.
// Checks: the calm composer bar and the options popover / phone sheets; a voice
// message (non-flat meter, send and discard by real clicks, the WAV that reaches
// the device, the microphone released); the voice-conversation bar (mute, end);
// no button under the composer replaced while a pointer is down on it.
// With --shots <dir>: screenshots of the bar, popover, badge and phone sheets.
// Ports 48860 (page) and 48861 (DevTools). Only the server and the Chrome process
// started here are stopped; the temporary directory is removed.
import { join } from 'node:path';
import { assert, evaluate, pressWithTiming, runChatPage, shots } from './chat-browser-runner.ts';

const press = pressWithTiming(120, 60);

await runChatPage({
	entry: 'voice-browser.html',
	port: 48860,
	tmp: process.env.VOICE_TMP,
	prefix: 'genui-voice-',
	flags: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
}, async (suite) => {
	const { page, check } = suite;
	const T = evaluate(page);
	const key = (type: 'keyDown' | 'keyUp', key: 'm' | 'Enter' | ' ', autoRepeat = false) => {
		const [code, windowsVirtualKeyCode] = { m: ['KeyM', 77], Enter: ['Enter', 13], ' ': ['Space', 32] }[key];
		return page.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, autoRepeat, text: type === 'keyUp' ? '' : key === 'Enter' ? '\r' : key });
	};
	const open = async (query = '', width = 1024, height = 800, dark = false) => {
		await page.viewport(width, height, dark);
		await page.goto(`http://localhost:48860/voice-browser.html${query}`);
		await page.waitFor('window.T && T.ready()', 'online with options', 15_000);
	};

	for (const trigger of ['.c-talk', '.c-mic']) {
		await check(trigger + ' releases the microphone if the controls fail to load', async () => {
			await page.send('Network.enable');
			await page.send('Network.setBlockedURLs', { urls: ['*composer-voice-*.js'] });
			try {
				await open();
				await press(page, trigger);
				await page.waitFor('T.toasts.includes(T.s.lazyFailed)', 'voice controls failed visibly', 1600);
				await page.waitFor('T.liveTracks() === 0 && T.visible(".c-talk") && T.visible(".c-mic")', 'ready to retry');
				assert(await T('T.prompts() === 0 && !T.c().voice.conversing.peek() && !T.c().voice.message.peek()'), 'capture still active');
			} finally {
				await page.send('Network.setBlockedURLs', { urls: [] });
			}
		});
	}
	for (const width of [1024, 390]) {
		await check('call shortcuts survive the first reply at ' + width + 'px', async () => {
			await open('', width);
			await press(page, '.c-talk');
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening');
			await T('void T.c().send("!slow")');
			await page.waitFor('T.visible(".c-vb-main[data-kind=square]") || T.visible(".c-call-main[data-kind=square]")', 'interrupt available');
			assert(await T('!!document.activeElement.closest(".c-voicebar, .c-call")'), 'lost call focus to ' + await T('T.active()'));
			await key('keyDown', 'm');
			await key('keyUp', 'm');
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "muted"', 'M mutes');
			await page.key('Escape');
			await page.waitFor('!T.c().voice.conversing.peek() && T.liveTracks() === 0', 'Escape releases the microphone');
		});
	}

	// ---- the composer bar and its options --------------------------------------------
	await open();
	// The microphone's code is in the voice chunk (src/chat/voice-kit.ts). Served 400 ms late, it
	// arrives after the tap: the microphone still opens (getUserMedia after the import) and records.
	await check('voice message, first use: the voice chunk arrives after the tap (served late); the microphone opens after the import and records', async () => {
		suite.delays.voice = 400;
		try {
			await T('(window.__atClick = null, document.addEventListener("click", () => { window.__atClick ??= T.c().hub.speechLoaded(); }, true), 1)');
			await press(page, '.c-mic');
			await page.waitFor('T.visible(".c-recording") === 1', 'recording row', 8000);
			assert((await T<boolean | null>('window.__atClick')) === false, 'the voice chunk was already there at the tap');
			// The pending row is immediate. Wait for actual audio after the
			// delayed import, including the fake microphone's quiet interval.
			await page.waitFor('T.levels()?.some(l => l > 0.05)', 'non-silent microphone input after loading', 5000);
			const levels = await T<number[]>('T.levels()');
			assert(levels.some((l) => l > 0.05), `levels flat: ${levels.slice(-8).join(',')}`);
			const ctx = await T<any[]>('T.contexts()');
			assert(ctx.at(-1)?.now === 'running', `AudioContext ${JSON.stringify(ctx)}`);
			await press(page, '.c-rec-discard', 150);
			await page.waitFor('T.visible(".c-recording") === 0', 'row gone');
			await page.waitFor('T.liveTracks() === 0', 'mic tracks stopped', 3000);
			return `not loaded at the tap; AudioContext ${ctx.at(-1).created}→${ctx.at(-1).now}; levels up to ${Math.max(...levels).toFixed(2)}`;
		} finally {
			suite.delays.voice = 0;
		}
	});
	await open();
	await check('the bar: attach, options, mic, voice; no pickers, no chips', async () => {
		const buttons = await T<string[]>('T.barButtons()');
		const names = buttons.map((b) => (b.includes('c-attach') ? 'attach' : b.includes('c-options-btn') ? 'options' : b.includes('c-mic') ? 'mic' : b.includes('c-talk') ? 'voice' : b));
		assert(JSON.stringify(names) === JSON.stringify(['attach', 'options', 'mic', 'voice']), `bar: ${names.join(', ')}`);
		assert((await T<number>('document.querySelectorAll(".c-composer .c-chip, .c-composer .c-pickers").length')) === 0, 'a chip or the pickers are still in the bar');
		await T(`T.fill('a draft')`);
		const withDraft = (await T<string[]>('T.barButtons()')).map((b) => (b.includes('c-attach') ? 'attach' : b.includes('c-options-btn') ? 'options' : b.includes('c-send') ? 'send' : b));
		assert(JSON.stringify(withDraft) === JSON.stringify(['attach', 'options', 'send']), `with a draft: ${withDraft.join(', ')}`);
		await T(`T.fill('')`);
		return names.join(' / ');
	});
	if (shots) await page.screenshot(join(shots, 'desktop-en-light-bar.png'));

	await check('options popover: a real click opens it with the four rows; a model choice applies, the popover stays open; Esc closes', async () => {
		await press(page, '.c-options-btn');
		await page.waitFor('T.visible(".c-options .c-opt-row") > 0', 'popover rows');
		const rows = await T<string[]>('T.rows()');
		assert(rows.length === 4 && rows[0]!.startsWith('Folder=') && rows[1] === 'Model=Model 1' && rows[2] === 'Thinking effort=Medium' && rows[3] === 'Permissions=Ask', `rows: ${rows.join(' | ')}`);
		if (shots) await page.screenshot(join(shots, 'desktop-en-light-popover.png'));
		await press(page, '.c-opt-row[data-key="option:model"]');
		await page.waitFor('T.choices().length === 12', '12 model choices');
		const choices = await T<{ name: string; checked: boolean }[]>('T.choices()');
		assert(choices[0]!.name === 'Model 1' && choices[0]!.checked && choices.filter((x) => x.checked).length === 1, 'the current model first and checked');
		const list = await T<any>('T.rect(".c-options-choices")');
		assert(list.scrollHeight > list.clientHeight && list.bottom <= list.vh, `bounded, scrolling list (${list.clientHeight}/${list.scrollHeight}, bottom ${list.bottom})`);
		if (shots) await page.screenshot(join(shots, 'desktop-en-light-models.png'));
		await press(page, '.c-opt-choice:nth-child(3)');
		await page.waitFor('T.modelValue() === "m2"', 'the engine took the model');
		await page.waitFor('T.rows()[1] === "Model=Model 3"', 'the row shows it');
		assert((await T<number>('T.visible(".c-options")')) === 1, 'the popover stays open after a choice');
		await page.key('Escape');
		await page.waitFor('T.visible(".c-options") === 0', 'Esc closes');
		const focus = await T<string>('T.active()');
		assert(focus.includes('c-options-btn'), `focus back on the button, not ${focus}`);
		return `${rows.join(' | ')}; model m0 → m2`;
	});

	await check('the badge: a mode that acts without asking shows it (with a tooltip); back to Ask hides it', async () => {
		const pick = async (name: string) => {
			await press(page, '.c-options-btn');
			await press(page, '.c-opt-row[data-key="mode"]');
			await page.waitFor(`T.choices().some((x) => x.name === ${JSON.stringify(name)})`, 'mode choices');
			const at = await T<number>(`T.choices().findIndex((x) => x.name === ${JSON.stringify(name)})`);
			await press(page, `.c-options-choices .c-opt-choice:nth-child(${at + 1})`);
		};
		await pick('Accept edits');
		await page.waitFor('T.mode() === "acceptEdits" && T.visible(".c-options-btn .c-opt-badge") === 1', 'badge shown');
		await page.key('Escape');
		const title = await T<string>('document.querySelector(".c-options-btn").title');
		assert(title.includes('Accept edits'), `tooltip: ${title}`);
		if (shots) await page.screenshot(join(shots, 'desktop-en-light-badge.png'));
		await pick('Ask');
		await page.waitFor('T.mode() === "default" && T.visible(".c-options-btn .c-opt-badge") === 0', 'badge hidden');
		await page.key('Escape');
		return title;
	});

	// ---- a voice message ---------------------------------------------------------------
	await check('voice message: the row appears, the meter moves (fake beep), the send button survives 30 frames and a held real click sends a 16 kHz WAV; mic released', async () => {
		const before = await T<number>('T.prompts()');
		await press(page, '.c-mic');
		await page.waitFor('T.visible(".c-recording") === 1', 'recording row');
		await Bun.sleep(1500);
		const ctx = await T<any[]>('T.contexts()');
		const levels = await T<number[]>('T.levels()');
		const heights = await T<number[]>('T.barHeights()');
		assert(levels.some((l) => l > 0.05), `levels flat: ${levels.slice(-8).join(',')}`);
		assert(heights.some((h) => h > 3), `bars flat: ${heights.slice(-8).join(',')}`);
		const same = await T<string>('T.sameFor(".c-rec-send", 30)');
		assert(same === 'same', `send button ${same}`);
		await press(page, '.c-rec-send', 150);
		await page.waitFor('T.visible(".c-recording") === 0', 'row gone', 8000);
		await page.waitFor(`T.prompts() > ${before}`, 'the prompt reached the device', 8000);
		const audio = await T<any>('T.lastAudio()');
		assert(audio && audio.mime === 'audio/wav' && audio.riff === 'RIFFWAVE' && audio.rate === 16000 && audio.channels === 1, `audio ${JSON.stringify(audio)}`);
		assert(audio.seconds > 1.2 && audio.seconds < 4, `duration ${audio.seconds}`);
		assert(audio.peak > 500, `the WAV is silent (peak ${audio.peak})`);
		await page.waitFor('document.querySelector(".c-thread .c-user .c-voice-play")', 'a user item with the voice message', 5000);
		await page.waitFor('T.liveTracks() === 0', 'mic tracks stopped', 3000);
		const removed = await T<string[]>('T.removedWhilePressed()');
		assert(!removed.length, `replaced while pressed: ${removed.join(', ')}`);
		await page.waitFor('T.idle()', 'idle', 10_000);
		return `AudioContext ${ctx.map((x) => `${x.created}→${x.now}`).join(', ')}; levels up to ${Math.max(...levels).toFixed(2)}; WAV ${audio.rate} Hz ${audio.seconds.toFixed(2)} s peak ${audio.peak}`;
	});

	await check('voice message: a held real click on discard drops it; nothing sent; mic released', async () => {
		const before = await T<number>('T.prompts()');
		await press(page, '.c-mic');
		await page.waitFor('T.visible(".c-recording") === 1', 'recording row');
		await Bun.sleep(800);
		await press(page, '.c-rec-discard', 150);
		await page.waitFor('T.visible(".c-recording") === 0', 'row gone');
		await page.waitFor('T.liveTracks() === 0', 'mic tracks stopped', 3000);
		await Bun.sleep(400);
		assert((await T<number>('T.prompts()')) === before, 'something was sent');
		assert(!(await T<string[]>('T.removedWhilePressed()')).length, 'a node was replaced while pressed');
		assert((await T<string>('T.active()')).length > 0, 'focus');
	});

	await check('a keyboard recording cannot send too early, Escape cancels and restores focus', async () => {
		const before = await T<number>('T.prompts()');
		await T('document.querySelector(".c-mic").focus()');
		await key('keyDown', 'Enter');
		await page.waitFor('T.visible(".c-rec-send") === 1', 'recording controls');
		const guarded = await T('document.querySelector(".c-rec-send").disabled');
		await key('keyDown', 'Enter', true);
		await key('keyUp', 'Enter');
		const focused = await T('document.activeElement.matches(".c-rec-discard")');
		assert(focused, 'holding Enter discarded the recording');
		await page.waitFor('T.visible(".c-rec-send:enabled") === 1', 'ready to send');
		await page.key('Tab');
		const reachable = await T('document.activeElement.matches(".c-rec-send")');
		await page.key('Escape');
		assert(guarded, 'too short to send');
		assert(reachable, 'Tab goes from cancel to send');
		await page.waitFor('T.liveTracks() === 0 && document.activeElement.matches(".c-mic")', 'cancel returns to record');
		assert(await T('T.prompts()') === before, 'nothing sent');
	});

	await check('cancelling during WAV conversion releases the mic and discards the late result', async () => {
		const before = await T<number>('T.prompts()');
		await T(`(() => {
			const proto = OfflineAudioContext.prototype;
			const decode = proto.decodeAudioData;
			proto.decodeAudioData = async function (...args) {
				proto.decodeAudioData = decode;
				await new Promise(r => { window.resumeDecode = r; });
				return decode.apply(this, args);
			};
			const voice = T.c().voice;
			const finish = voice.finish;
			voice.finish = function (...args) {
				voice.finish = finish;
				return window.finished = finish.apply(this, args);
			};
		})()`);
		await press(page, '.c-mic');
		await page.waitFor('T.visible(".c-rec-send:enabled")', 'recording ready');
		await press(page, '.c-rec-send');
		await page.waitFor('window.resumeDecode && T.visible(".c-rec-discard:enabled")', 'cancel during conversion');
		await page.key('Escape');
		await page.waitFor('T.liveTracks() === 0 && !T.visible(".c-recording")', 'stopped before conversion completes');
		await T('(window.resumeDecode(), window.finished)');
		assert(await T('T.prompts()') === before, 'a late WAV was sent');
	});

	// ---- the voice conversation ----------------------------------------------------------
	await check('voice conversation: mute (held real click) flips, unmute, end removes the bar and releases the mic', async () => {
		await press(page, '.c-talk');
		await page.waitFor('T.visible(".c-voicebar .c-voice-mute") === 1 && T.c().voice.conversation.peek()?.phase === "listening"', 'listening', 8000);
		await Bun.sleep(600);
		const same = await T<string>('T.sameFor(".c-voice-mute", 30)');
		assert(same === 'same', `mute button ${same}`);
		await press(page, '.c-voice-mute', 150);
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "muted" && document.querySelector(".c-voice-mute").getAttribute("aria-pressed") === "true"', 'muted');
		await press(page, '.c-voice-mute', 150);
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'unmuted');
		await press(page, '.c-voice-end', 150);
		await page.waitFor('T.visible(".c-voicebar") === 0 && !T.c().voice.conversing.peek()', 'bar gone');
		await page.waitFor('T.liveTracks() === 0', 'mic tracks stopped', 3000);
		assert(!(await T<string[]>('T.removedWhilePressed()')).length, 'a node was replaced while pressed');
		await page.waitFor('T.idle()', 'idle', 15_000);
	});

	await check('call controls: M mutes and unmutes, Escape releases the mic and returns focus without sending', async () => {
		const before = await T<number>('T.prompts()');
		try {
			await T('document.querySelector(".c-talk").focus()');
			await page.key('Enter');
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening');
			assert(await T('document.activeElement.closest(".c-voicebar") !== null'), 'call owns keyboard focus');
			await T('document.body.appendChild(Object.assign(document.createElement("input"), { id: "typing" })).focus()');
			await key('keyDown', 'm');
			await key('keyUp', 'm');
			await page.key('Escape');
			assert(await T('T.c().voice.conversation.peek()?.phase === "listening"'), 'call must leave typing alone');
			await T('document.getElementById("typing").remove(), document.querySelector(".c-voicebar").focus()');
			await key('keyDown', 'm');
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "muted"', 'keyboard mute');
			await key('keyDown', 'm', true);
			assert(await T('T.c().voice.conversation.peek()?.phase === "muted"'), 'holding M must not reopen the microphone');
			await key('keyUp', 'm');
			await key('keyDown', 'm');
			await key('keyUp', 'm');
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'keyboard unmute');
			await page.key('Escape');
			await page.waitFor('T.liveTracks() === 0 && document.activeElement.matches(".c-talk")', 'focus restored');
			assert(await T('T.prompts()') === before, 'no accidental send');
		} finally {
			await T('document.getElementById("typing")?.remove(), T.c().voice.stop()');
		}
	});

	await check('a held click or repeating Enter never undoes a mute, then keyboard hang-up restores focus', async () => {
		await press(page, '.c-talk');
		try {
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening');
			const { x, y } = await T('T.box(".c-voice-mute")');
			await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
			await key('keyDown', 'm');
			await key('keyUp', 'm');
			await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
			assert(await T('T.c().voice.conversation.peek()?.phase === "muted"'), 'releasing the pointer undid M');
			await key('keyDown', ' ');
			await key('keyUp', ' ');
			assert(await T('T.c().voice.conversation.peek()?.phase === "listening"'), 'a fresh Space press should unmute');
			await key('keyDown', 'Enter');
			await key('keyDown', 'Enter', true);
			await key('keyUp', 'Enter');
			assert(await T('T.c().voice.conversation.peek()?.phase === "muted"'), 'holding Enter reopened the microphone');
			await page.key('Tab');
			await page.key('Enter');
			assert(await T('T.liveTracks() === 0 && document.activeElement.matches(".c-talk")'), 'hang-up lost focus');
		} finally {
			await T('T.c().voice.stop()');
		}
	});

	await check('cancel while waiting for microphone access, then release a late grant without sending', async () => {
		const before = await T<number>('T.prompts()');
		await T(`(() => {
			const media = navigator.mediaDevices;
			const get = media.getUserMedia;
			media.getUserMedia = (options) => new Promise(resolve => {
				window.grantLater = async () => {
					media.getUserMedia = get;
					resolve(await get.call(media, options));
				};
			});
		})()`);
		await press(page, '.c-mic');
		await page.waitFor('window.grantLater && T.visible(".c-rec-opening") === 1', 'cancel while waiting');
		assert(await T('document.activeElement.matches(".c-rec-discard")'), 'Escape target after a pointer click');
		await page.key('Escape');
		await T('window.grantLater()');
		await page.waitFor('T.visible(".c-mic") === 1 && T.liveTracks() === 0', 'late grant released');
		assert(await T('T.prompts()') === before, 'cancelling must not send a message');
	});

	await check('a refused microphone offers a retry in place, then hangs up cleanly', async () => {
		await T(`(() => {
			const media = navigator.mediaDevices;
			const get = media.getUserMedia;
			media.getUserMedia = async () => {
				media.getUserMedia = get;
				throw new DOMException('Permission denied', 'NotAllowedError');
			};
		})()`);
		await press(page, '.c-talk');
		await page.waitFor('T.visible(".c-voicebar[data-error] .c-vb-main[aria-label=Retry]:enabled") === 1', 'retry after error');
		assert(await T('T.liveTracks()') === 0, 'a refused call holds no tracks');
		if (shots) await page.screenshot(join(shots, 'desktop-voice-retry.png'));
		await press(page, '.c-vb-main');
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening" && T.liveTracks() === 1', 'retry starts one microphone');
		const focused = await T('document.activeElement.closest(".c-voicebar") !== null');
		await press(page, '.c-voice-end');
		await page.waitFor('!T.c().voice.conversing.peek() && T.liveTracks() === 0', 'mic released');
		assert(focused, 'retry lost the call shortcuts');
	});

	await check('muted: only Unmute is offered (no second button for it); Escape ends without a send', async () => {
		const before = await T<number>('T.prompts()');
		await press(page, '.c-talk');
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening');
		await T('document.querySelector(".c-voicebar .c-voice-mute").focus()');
		await key('keyDown', ' ');
		await key('keyDown', 'm');
		await key('keyUp', 'm');
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "muted" && !T.visible(".c-vb-main")', 'muted, no main action');
		await key('keyUp', ' ');
		assert(await T('T.c().voice.conversation.peek()?.phase === "muted"'), 'releasing Space activated a different action');
		assert(await T('document.querySelector(".c-voicebar .c-voice-mute").getAttribute("aria-pressed") === "true"'), 'mute not pressed');
		await page.key('Escape');
		await page.waitFor('T.liveTracks() === 0 && !T.c().voice.conversing.peek()', 'ended');
		assert((await T('T.prompts()')) === before, 'ending should not send');
	});

	await check('Space on Interrupt stops the agent once and Escape still hangs up', async () => {
		const before = await T<number>('T.agent.cancels');
		await press(page, '.c-talk');
		try {
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening');
			await T('void T.c().send("!slow")');
			await page.waitFor('T.visible(".c-vb-main[data-kind=square]") && T.agent.prompts.at(-1)?.prompt[0]?.text === "!slow"', 'interrupt available');
			await T('document.querySelector(".c-vb-main").focus()');
			await key('keyDown', ' ');
			await key('keyUp', ' ');
			await page.waitFor('T.idle() && !T.visible(".c-vb-main[data-kind=square]")', 'interrupted');
			assert(await T('T.agent.cancels') === before + 1, 'unexpected number of interrupts');
			await page.key('Escape');
			assert(await T('!T.c().voice.conversing.peek() && T.liveTracks() === 0'), 'Stop lost the hang-up shortcut');
		} finally {
			await T('T.c().voice.stop()');
		}
	});

	await check('hanging up mid-reply leaves the text input focused when the call button is absent', async () => {
		await press(page, '.c-talk');
		try {
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening');
			await T('void T.c().send("!slow")');
			await page.waitFor('T.visible(".c-vb-main[data-kind=square]") && !document.querySelector(".c-talk")', 'reply in progress');
			await T('document.querySelector(".c-voice-end").focus()');
			await page.key('Escape');
			assert(await T('T.liveTracks() === 0 && document.activeElement.matches(".c-input")'), 'focus lost on hang-up');
		} finally {
			await T('(T.c().voice.stop(), T.c().cancel())');
			await page.waitFor('T.idle()', 'finished');
		}
	});

	await check('while a reply streams: holding the stop button for 300 ms, nothing under the composer is replaced', async () => {
		await T(`void T.c().send('!say ' + 'Streaming words arrive one chunk after another. '.repeat(120))`);
		await page.waitFor('T.c().busy.peek() && T.visible(".c-stop") > 0', 'streaming', 8000);
		await T('T.fill("a follow-up to keep")');
		await page.waitFor('T.visible(".c-queue-send") && T.visible(".c-stop")', 'Stop and Queue together');
		if (shots) await page.screenshot(join(shots, 'desktop-streaming-draft.png'));
		const same = await T<string>('T.sameFor(".c-actions .c-stop", 20)');
		assert(same === 'same', `stop button ${same}`);
		await press(page, '.c-actions .c-stop', 300);
		await page.waitFor('!T.c().busy.peek()', 'stopped', 8000);
		assert(await T('document.querySelector(".c-input").value') === 'a follow-up to keep', 'Stop lost the draft');
		await T('T.fill("")');
		assert(!(await T<string[]>('T.removedWhilePressed()')).length, 'a node was replaced while pressed');
	});

	await check('the history list while a reply streams and the list keeps changing: held real clicks open, rename and remove; no row replaced under the pointer', async () => {
		await T('T.seedHistory(6)');
		await page.waitFor('document.querySelectorAll(".c-hist").length >= 6', 'six rows');
		await T(`void T.c().send('!say ' + 'Streaming words arrive one chunk after another. '.repeat(120))`);
		await page.waitFor('T.c().busy.peek()', 'streaming', 8000);
		await T('T.churn(true)');
		await Bun.sleep(150);
		await press(page, '.c-hist[data-session="h1"] .c-hist-open', 250);
		await page.waitFor('T.c().conversationId.peek() === "h1" && document.querySelector(".c-user .c-bubble")?.textContent === "Question 1"', 'opened by a held click', 8000);
		await press(page, '.c-hist[data-session="h2"] .c-hist-act:first-child', 200);
		await page.waitFor('document.activeElement?.classList.contains("c-rename")', 'renaming');
		await Bun.sleep(200); // the list keeps changing: the field stays
		assert(await T<boolean>('document.activeElement?.classList.contains("c-rename")'), 'the rename field was pulled away');
		await page.key('Escape');
		await press(page, '.c-hist[data-session="h4"] .c-hist-act:last-child', 200);
		await page.waitFor('!T.listed().includes("h4")', 'removed by a held click');
		await T('T.churn(false)');
		const removed = await T<string[]>('T.removedWhilePressed()');
		assert(!removed.length, `replaced while pressed: ${removed.join(', ')}`);
	});

	// ---- phones (390 × 844) ----------------------------------------------------------------
	for (const [lang, dark] of [['en', false], ['zh', false], ['zh', true]] as const) {
		const tag = `phone-${lang}-${dark ? 'dark' : 'light'}`;
		await open(`?lang=${lang}`, 390, 844, dark);
		await check(`${tag}: the call takes the whole screen; mute and hang-up fit; it folds into the message box and back`, async () => {
			await press(page, '.c-talk');
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening" && T.visible(".c-call[data-open]")', 'the call screen');
			const policy = await T<string>('document.querySelector(".c-talk").getAttribute("aria-description")');
			assert(policy.includes(lang === 'zh' ? '允许一次' : 'allowed once'), 'voice permission disclosure missing: ' + policy);
			await Bun.sleep(1150);
			const orb = await T<string>('document.querySelector(".c-call .c-orb").style.getPropertyValue("--l")');
			assert(Number(orb) > 0, `the picture does not follow the microphone: --l ${orb}`);
			if (shots) await page.screenshot(join(shots, `${tag}-listening.png`));
			await press(page, '.c-call-mute');
			await page.waitFor('T.c().voice.conversation.peek()?.phase === "muted" && document.querySelector(".c-call-mute").getAttribute("aria-pressed") === "true"', 'muted');
			assert(await T('Array.from(document.querySelectorAll(".c-call button")).every(b => !b.checkVisibility() || b.getBoundingClientRect().right <= innerWidth)'), 'button overflows');
			if (shots) await page.screenshot(join(shots, `${tag}-muted.png`));
			const compact = lang === 'zh' && !dark;
			if (compact) {
				await page.viewport(320, 640, dark);
				await page.waitFor('innerWidth === 320 && document.body.scrollWidth <= 320 && T.visible(".c-call-end")', 'compact call controls');
				assert(await T('document.querySelector(".c-call-end").getBoundingClientRect().bottom <= 640'), 'hang-up below the screen');
				if (shots) await page.screenshot(join(shots, 'phone320-muted.png'));
			}
			// The agent draws a block meanwhile: the call screen says so, one tap away.
			await T(`void T.c().send('!tool ui_render ' + JSON.stringify({ document: { version: 1, id: 'during-call', revision: 1, state: {}, root: { id: 'r', type: 'text', text: 'A block' } } }))`);
			await page.waitFor('T.visible(".c-call .c-call-new") === 1', 'the call says there is something new');
			if (shots) await page.screenshot(join(shots, `${tag}-new-in-chat.png`));
			await press(page, '.c-call-fold');
			await page.waitFor('!T.visible(".c-call[data-open]") && T.visible(".c-voicebar .c-vb-expand")', 'folded into the message box');
			if (shots) await page.screenshot(join(shots, `${tag}-folded.png`));
			await press(page, '.c-vb-expand');
			await page.waitFor('T.visible(".c-call[data-open]")', 'back to the call');
			assert(await T('T.visible(".c-call .c-call-new") === 0'), 'seen: no longer offered');
			await page.waitFor(`(() => {
				const {x, y} = T.box(".c-call-end");
				return !!document.elementFromPoint(x, y)?.closest(".c-call-end");
			})()`, 'hang-up is clickable');
			await press(page, '.c-call-end');
			await page.waitFor('T.liveTracks() === 0 && T.visible(".c-talk") && !document.querySelector(".c-call")', 'call ended');
			if (compact) await page.viewport(390, 844, dark);
		});
		await check(`${tag}: "+" opens a short attach-only sheet`, async () => {
			const bar = await T<string[]>('T.barButtons()');
			assert(bar.some((b) => b.includes('c-more')) && bar.some((b) => b.includes('c-options-btn')) && !bar.some((b) => b.includes('c-attach')), `bar: ${bar.join(', ')}`);
			if (shots) await page.screenshot(join(shots, `${tag}-bar.png`));
			await press(page, '.c-more');
			await page.waitFor('T.visible(".c-attach-sheet") === 1', 'attach sheet');
			await Bun.sleep(400); // the opening animation
			const r = await T<any>('T.rect(".c-attach-sheet")');
			assert(r.height <= r.vh * 0.35, `sheet ${r.height}px of ${r.vh}`);
			const tiles = await T<number>('document.querySelectorAll(".c-attach-sheet .c-tile").length');
			const other = await T<number>('document.querySelectorAll(".c-attach-sheet .c-opt-row, .c-attach-sheet .c-choice, .c-attach-sheet .c-sheet-group").length');
			assert(tiles >= 2 && tiles <= 3 && other === 0, `tiles ${tiles}, other ${other}`);
			assert((await T<number>('T.lowest(".c-attach-sheet")')) <= r.vh + 0.5, 'below the viewport');
			if (shots) await page.screenshot(join(shots, `${tag}-attach-sheet.png`));
			await page.key('Escape');
			await page.waitFor('T.visible(".c-attach-sheet") === 0', 'closed');
			return `${Math.round(r.height)} px of ${r.vh}`;
		});
		await check(`${tag}: the options sheet shows the four rows without scrolling; 12 models in a bounded list; a pick updates row and engine`, async () => {
			await press(page, '.c-options-btn');
			await page.waitFor('T.visible(".c-options-sheet .c-opt-row") === 4', 'four rows');
			await Bun.sleep(400);
			const sheet = await T<any>('T.rect(".c-options-sheet")');
			assert(sheet.scrollHeight <= sheet.clientHeight && sheet.height <= sheet.vh * 0.7, `sheet ${sheet.height}/${sheet.vh}, scroll ${sheet.scrollHeight}/${sheet.clientHeight}`);
			const rows = await T<string[]>('T.rows()');
			const value = await T<string>('T.c().configOptions.peek().find((o) => o.category === "model").options.find((x) => x.value === T.modelValue()).name');
			assert(rows[1]!.endsWith(`=${value}`), `model row ${rows[1]} (current ${value})`);
			const lowest = await T<number>('T.lowest(".c-options-sheet")');
			assert(lowest <= sheet.vh + 0.5, `below the viewport: ${lowest} > ${sheet.vh}`);
			if (shots) await page.screenshot(join(shots, `${tag}-options-sheet.png`));
			await press(page, '.c-opt-row[data-key="option:model"]');
			await page.waitFor('T.choices().length === 12', '12 models');
			await Bun.sleep(100);
			const list = await T<any>('T.rect(".c-options-sheet .c-options-choices")');
			const choices = await T<{ name: string; checked: boolean }[]>('T.choices()');
			assert(choices[0]!.checked && choices[0]!.name === value, 'the current model first and checked');
			assert(list.scrollHeight > list.clientHeight && list.bottom <= list.vh, `bounded scrolling list ${list.clientHeight}/${list.scrollHeight}`);
			const lowestList = await T<number>('T.lowest(".c-options-sheet")');
			assert(lowestList <= list.vh + 0.5, `below the viewport: ${lowestList} > ${list.vh}`);
			if (shots) await page.screenshot(join(shots, `${tag}-models.png`));
			await press(page, '.c-options-choices .c-opt-choice:nth-child(2)');
			const picked = choices[1]!.name;
			await page.waitFor(`T.rows()[1]?.endsWith(${JSON.stringify(`=${picked}`)})`, 'the row shows the pick');
			const engine = await T<string>('T.c().configOptions.peek().find((o) => o.category === "model").options.find((x) => x.value === T.modelValue()).name');
			assert(engine === picked, `engine ${engine}, picked ${picked}`);
			await page.key('Escape');
			await page.waitFor('T.visible(".c-options-sheet") === 0', 'closed');
			const focus = await T<string>('T.active()');
			assert(focus.includes('c-options-btn'), `focus back on the button, not ${focus}`);
			return `sheet ${Math.round(sheet.height)} px; list ${list.clientHeight}/${list.scrollHeight}; ${value} → ${picked}`;
		});
	}
	if (shots) {
		// Desktop, Chinese, dark: the bar, the popover and the badge.
		await open('?lang=zh', 1024, 800, true);
		await page.screenshot(join(shots, 'desktop-zh-dark-bar.png'));
		await press(page, '.c-options-btn');
		await page.waitFor('T.visible(".c-options .c-opt-row") > 0', 'popover');
		await page.screenshot(join(shots, 'desktop-zh-dark-popover.png'));
		await press(page, '.c-opt-row[data-key="mode"]');
		await page.waitFor('T.choices().length > 1', 'modes');
		await press(page, '.c-options-choices .c-opt-choice:nth-child(2)');
		await page.key('Escape');
		await page.waitFor('T.visible(".c-options-btn .c-opt-badge") === 1', 'badge');
		await page.screenshot(join(shots, 'desktop-zh-dark-badge.png'));
	}
});
