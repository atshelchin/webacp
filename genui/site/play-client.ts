// The landing page's script (site/play.ts bundles it): each .play block's document, run by the
// app's own runtime. When a document cannot be shown, its words stay as the page has them.
import { createRuntime } from '../src/core/runtime.ts';
import { labels } from '../src/rich/labels.ts';

if (document.documentElement.lang.startsWith('zh')) Object.assign(labels, { copy: '复制', copyCode: '复制代码', copied: '已复制', copyFailed: '复制失败', noVoice: '这个浏览器没有能朗读它的语音。' });

for (const block of document.querySelectorAll<HTMLElement>('.play')) {
	const mount = block.querySelector<HTMLElement>('.play-stage')!;
	const say = block.querySelector<HTMLElement>('.play-say')!;
	const runtime = createRuntime({
		mount,
		onToast: (text) => (say.textContent = text),
		onError: (m) => console.error('[play]', m),
	});
	const r = runtime.host.applyDocument(JSON.parse(block.querySelector('script[type="application/json"]')!.textContent!));
	// A step much shorter than the last one would leave its question above the screen: bring the card back.
	let height = mount.offsetHeight;
	new ResizeObserver(() => {
		const shrunk = height - mount.offsetHeight > 120;
		height = mount.offsetHeight;
		if (shrunk && block.getBoundingClientRect().top < 0) block.scrollIntoView({ block: 'start' });
	}).observe(mount);
	if (r.ok) block.dataset.live = '';
	else console.error('[play]', r.errors?.join('; '));
}
