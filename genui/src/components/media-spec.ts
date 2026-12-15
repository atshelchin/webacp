// The specs of `image`, `audio` and `video`, so that the players (media.ts) load on first
// use. The props mirror media.ts's definitions exactly (tests/lazy.test.ts compares them):
// media.ts imports these same specs, so a prop change belongs here alone.
import { P } from '../core/protocol.ts';
import type { ComponentDef, ComponentImpl } from '../core/registry.ts';

const ratio = P.enum(['auto', 'square', 'landscape', 'wide', 'portrait'], { default: 'auto', doc: 'aspect ratio: 1:1, 4:3, 16:9, 3:4' });
const caption = P.string({ doc: 'text under the media' });

/** height / width by `ratio` (theme.css .g-media[data-ratio]). */
const RATIOS: Record<string, number> = { square: 1, landscape: 3 / 4, wide: 9 / 16, portrait: 4 / 3 };

async function impl(type: string): Promise<ComponentImpl> {
	const def = (await import('./media.ts')).media.find((d) => d.type === type);
	if (!def?.create || !def.update) throw new Error(`media.ts has no "${type}"`);
	return { create: def.create, update: def.update };
}

export const imageSpec = {
	type: 'image',
	summary: 'Image (lazy-loaded).',
	children: 'none',
	props: {
		src: P.url('image', { required: true }),
		alt: P.string({ default: '', doc: 'describe the image; "" if decorative' }),
		ratio,
		fit: P.enum(['cover', 'contain'], { default: 'cover', doc: 'how it fills a fixed ratio' }),
		caption,
	},
} satisfies ComponentDef;

export const audioSpec = {
	type: 'audio',
	summary: 'Audio player: play button, waveform to seek, time, speed. Never autoplays.',
	children: 'none',
	props: {
		src: P.url('media', { required: true }),
		title: P.string({ doc: 'small label on the player border' }),
		caption,
		download: P.boolean({ default: false, doc: 'show a download button' }),
	},
} satisfies ComponentDef;

export const videoSpec = {
	type: 'video',
	summary: 'Video player with its own controls (keyboard, captions, full screen); never autoplays.',
	children: 'none',
	props: {
		src: P.url('media', { required: true }),
		poster: P.url('image', { doc: 'image shown before playing' }),
		ratio: P.enum(['square', 'landscape', 'wide', 'portrait'], { default: 'wide' }),
		caption,
		captions: P.url('media', { doc: 'WebVTT subtitles' }),
	},
} satisfies ComponentDef;

export const media: ComponentDef[] = [
	{
		...imageSpec,
		load: () => impl('image'),
		skeleton: (p) => (RATIOS[p.ratio as string] ? { ratio: RATIOS[p.ratio as string] } : {}),
	},
	{
		...audioSpec,
		load: () => impl('audio'),
		skeleton: () => ({ height: 58 }),
	},
	{
		...videoSpec,
		load: () => impl('video'),
		skeleton: (p) => ({ ratio: RATIOS[p.ratio as string] ?? 9 / 16 }),
	},
];
