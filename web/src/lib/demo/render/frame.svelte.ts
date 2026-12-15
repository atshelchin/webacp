/** `current` follows `get()`, at most once an animation frame. A reply streams in as
 * many small chunks, often several a frame: drawing each would be work no one sees.
 * Create it while a component starts (it uses effects). */
export class PerFrame<T> {
	#value = $state<T>();

	constructor(get: () => T) {
		this.#value = get();
		let frame = 0;
		$effect(() => {
			get();
			frame ||= requestAnimationFrame(() => {
				frame = 0;
				this.#value = get();
			});
		});
		$effect(() => () => cancelAnimationFrame(frame));
	}

	get current(): T {
		return this.#value as T;
	}
}
