// The browser's device capabilities as page tools. Those that take something
// from the person (camera, files, a link, a scan) put a card in the
// conversation that they must act on (`device` item); the others run at once,
// with the browser's own prompt where it has one (location, clipboard). What a card's
// answer becomes (./device-result.ts) is loaded when one is answered.
import { deviceSchemas } from '../../../clients/ts/tool-schemas.ts';
import { json, object, text, toolError } from './results.ts';
import type { PageTool } from './tools.ts';
import { clip, message } from './util.ts';

const device = (name: keyof typeof deviceSchemas) => ({
	name, group: 'device' as const, ...deviceSchemas[name](),
});

const KINDS = ['qr', 'lumen'] as const;

export const DEVICE_TOOLS: PageTool[] = [
	{
		...device('device_info'),
		async run(_args, host) {
			return json(await host.env.device.info());
		},
	},
	{
		...device('get_location'),
		async run(args, host) {
			try {
				return json(await host.env.device.location(args.precise === true));
			} catch (error) {
				return text(`Location unavailable: ${message(error)}`, true);
			}
		},
	},
	{
		...device('clipboard_read'),
		async run(_args, host) {
			try {
				return text(await host.env.device.clipboardRead());
			} catch (error) {
				return text(`Could not read the clipboard: ${message(error)}`, true);
			}
		},
	},
	{
		...device('clipboard_write'),
		async run(args, host) {
			if (typeof args.text !== 'string') return toolError('Give the "text" to copy.');
			if (args.text.length > 100_000) return toolError('Text to copy is too long (max 100,000 characters).');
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
		...device('notify'),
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
		...device('take_photo'),
		run(args, host) {
			return host.deviceAction({ action: 'camera', facing: args.facing === 'environment' ? 'environment' : 'user' });
		},
	},
	{
		...device('pick_files'),
		run(args, host) {
			const accept = typeof args.accept === 'string' && /^[\w.*+/,\s-]{1,200}$/.test(args.accept) ? args.accept : undefined;
			return host.deviceAction({ action: 'files', accept, multiple: args.multiple === true });
		},
	},
	{
		...device('speak'),
		run(args, host) {
			if (typeof args.text !== 'string' || !args.text.trim()) return toolError('Give the "text" to speak.');
			const lang = typeof args.lang === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/.test(args.lang) ? args.lang : undefined;
			void host.env.audio.speak(clip(args.text, 4000), lang);
			return text('Speaking.');
		},
	},
	{
		...device('open_url'),
		run(args, host) {
			const url = typeof args.url === 'string' ? args.url.trim() : '';
			let ok = false;
			try {
				const parsed = new URL(url);
				ok = /^https?:$/.test(parsed.protocol) && !parsed.username && !parsed.password && url.length <= 2000;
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
