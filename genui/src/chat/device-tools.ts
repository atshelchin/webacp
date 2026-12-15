// The browser's device capabilities as page tools. Those that take something
// from the person (camera, files, a link, a scan) put a card in the
// conversation that they must act on (`device` item); the others run at once,
// with the browser's own prompt where it has one (location, clipboard). What a card's
// answer becomes (./device-result.ts) is loaded when one is answered.
import { json, object, text, toolError } from './results.ts';
import type { PageTool } from './tools.ts';
import { clip, message } from './util.ts';


const KINDS = ['qr', 'lumen'] as const;

export const DEVICE_TOOLS: PageTool[] = [
	{
		name: 'device_info',
		group: 'device',
		description: "The person's browser and device: language, time zone and local time, screen and window size, color scheme, platform, online state, battery if known.",
		inputSchema: object(),
		async run(_args, host) {
			return json(await host.env.device.info());
		},
	},
	{
		name: 'get_location',
		group: 'device',
		description: "The person's current location from the browser (the browser asks them first).",
		inputSchema: object({ precise: { type: 'boolean', description: 'Ask for high accuracy (GPS).' } }),
		async run(args, host) {
			try {
				return json(await host.env.device.location(args.precise === true));
			} catch (error) {
				return text(`Location unavailable: ${message(error)}`, true);
			}
		},
	},
	{
		name: 'clipboard_read',
		group: 'device',
		description: "Read the text on the person's clipboard (the browser may ask them).",
		inputSchema: object(),
		async run(_args, host) {
			try {
				return text(await host.env.device.clipboardRead());
			} catch (error) {
				return text(`Could not read the clipboard: ${message(error)}`, true);
			}
		},
	},
	{
		name: 'clipboard_write',
		group: 'device',
		description: "Put text on the person's clipboard, ready to paste.",
		inputSchema: object({ text: { type: 'string' } }, ['text']),
		async run(args, host) {
			if (typeof args.text !== 'string') return toolError('Give the "text" to copy.');
			try {
				await host.env.device.clipboardWrite(args.text);
				host.toast(host.s.clipboardByAgent);
				return text('Copied.');
			} catch (error) {
				return text(`Could not write the clipboard (the page may not be focused): ${message(error)}`, true);
			}
		},
	},
	{
		name: 'notify',
		group: 'device',
		description: 'Show a system notification (useful when a long task finishes); falls back to a toast if notifications are off.',
		inputSchema: object({ title: { type: 'string' }, body: { type: 'string' } }, ['title']),
		run(args, host) {
			const title = typeof args.title === 'string' ? clip(args.title, 120) : '';
			const body = typeof args.body === 'string' ? clip(args.body, 500) : undefined;
			if (!title) return toolError('Give a "title".');
			if (host.env.notifications.show({ title, body })) return text('Notified.');
			host.toast([title, body].filter(Boolean).join(': '));
			return text('Notifications are off in this browser; showed a toast instead.');
		},
	},
	{
		name: 'take_photo',
		group: 'device',
		description: "Take a photo with the person's camera: they see a preview in the conversation and press the shutter. Returns the image.",
		inputSchema: object({ facing: { type: 'string', enum: ['user', 'environment'], description: 'Front (user) or back camera.' } }),
		run(args, host) {
			return host.deviceAction({ action: 'camera', facing: args.facing === 'environment' ? 'environment' : 'user' });
		},
	},
	{
		name: 'pick_files',
		group: 'device',
		description: 'Ask the person to choose files in the browser (from any device they use, e.g. a phone). Returns text files as text and images as images; other files by name and size.',
		inputSchema: object({ accept: { type: 'string', description: 'e.g. "image/*" or ".csv,.txt"' }, multiple: { type: 'boolean' } }),
		run(args, host) {
			const accept = typeof args.accept === 'string' && /^[\w.*+/,\s-]{1,200}$/.test(args.accept) ? args.accept : undefined;
			return host.deviceAction({ action: 'files', accept, multiple: args.multiple === true });
		},
	},
	{
		name: 'speak',
		group: 'device',
		description: "Read text aloud with the browser's speech synthesis.",
		inputSchema: object({ text: { type: 'string' }, lang: { type: 'string', description: 'BCP 47, e.g. "en-US", "zh-CN".' } }, ['text']),
		run(args, host) {
			if (typeof args.text !== 'string' || !args.text.trim()) return toolError('Give the "text" to speak.');
			const lang = typeof args.lang === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(args.lang) ? args.lang : undefined;
			void host.env.audio.speak(clip(args.text, 4000), lang);
			return text('Speaking.');
		},
	},
	{
		name: 'open_url',
		group: 'device',
		description: 'Offer to open a link in a new browser tab; the person clicks to open it.',
		inputSchema: object({ url: { type: 'string' } }, ['url']),
		run(args, host) {
			const url = typeof args.url === 'string' ? args.url.trim() : '';
			let ok = false;
			try {
				ok = /^https?:$/.test(new URL(url).protocol) && url.length <= 2000;
			} catch {
				ok = false;
			}
			if (!ok) return toolError('Only http(s) links can be opened.');
			return host.deviceAction({ action: 'open_url', url });
		},
	},
	{
		name: 'scan_code',
		group: 'device',
		description:
			"Ask the person to scan a QR code or a Lumen code with their camera. Returns a QR code's text; for a Lumen file its name and size, and its content when it is text or an image. `kinds` limits what to look for (default both).",
		inputSchema: object({ kinds: { type: 'array', items: { type: 'string', enum: ['qr', 'lumen'] } } }),
		run(args, host) {
			if (!host.env.scan.available()) return toolError('This browser cannot scan codes here (no camera scanner in this page).');
			const kinds = Array.isArray(args.kinds) ? KINDS.filter((k) => args.kinds.includes(k)) : [];
			return host.deviceAction({ action: 'scan', ...(kinds.length ? { kinds } : {}) });
		},
	},
];
