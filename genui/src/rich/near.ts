// Heavy rich content (diagrams, code highlighting) does its work once it is on the page and,
// inside a container marked `data-lazy-rich` (the chat thread), only when it comes near the
// viewport: a long conversation does not draw every diagram it ever showed when it opens.
const MARGIN = '800px 0px';
const waiting = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | null = null;

/** Runs `work` once `el` is near the viewport (see above); returns a cancel. */
export function whenNear(el: Element, work: () => void): () => void {
	if (typeof IntersectionObserver !== 'function') {
		work();
		return () => {};
	}
	observer ??= new IntersectionObserver(
		(entries) => {
			for (const e of entries) {
				const run = waiting.get(e.target);
				if (!run) continue;
				// Outside a lazy container: as soon as it is on the page (as before).
				if (!e.isIntersecting && !(e.target.isConnected && !e.target.closest('[data-lazy-rich]'))) continue;
				waiting.delete(e.target);
				observer!.unobserve(e.target);
				run();
			}
		},
		// scrollMargin: also near the edge of a scrolling container (where supported).
		{ rootMargin: MARGIN, scrollMargin: MARGIN } as IntersectionObserverInit,
	);
	waiting.set(el, work);
	observer.observe(el);
	return () => {
		if (!waiting.has(el)) return;
		waiting.delete(el);
		observer?.unobserve(el);
	};
}
