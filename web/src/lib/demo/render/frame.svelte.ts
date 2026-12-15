/** `current` follows `get()`, at most once an animation frame. A reply streams in as
 * many small chunks, often several a frame: drawing each would be work no one sees.
 * Create it while a component starts (it uses effects). */
export class PerFrame<T> {
	#value = $state<T>();

	constructor(get: () => T) {
		let drawn = get();
		this.#value = drawn;
		let frame = 0;
		$effect(() => {
			if (Object.is(get(), drawn)) return;
			frame ||= requestAnimationFrame(() => {
				frame = 0;
				drawn = get();
				this.#value = drawn;
			});
		});
		$effect(() => () => cancelAnimationFrame(frame));
	}

	get current(): T {
		return this.#value as T;
	}
}
