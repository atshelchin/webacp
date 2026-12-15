import { PerFrame } from '../../src/lib/demo/render/frame.svelte.ts';

// Give PerFrame the same reactive input and effect lifetime as a RichText component.
export function stream() {
	let text = $state('start');
	let shown: PerFrame<string>;
	const dispose = $effect.root(() => {
		shown = new PerFrame(() => text);
	});
	return { dispose, append: (chunk: string) => { text += chunk; }, read: () => shown.current };
}
