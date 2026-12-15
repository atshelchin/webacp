// At most MAX_LIVE widget frames run in a page at once (each is a process with its
// own JS heap). Starting one more suspends the least recently visible live frame
// that is off screen (or, when all are on screen, the least recently visible one).

export const MAX_LIVE = 8;

export interface LiveSlot {
	/** On screen now. */
	visible: boolean;
	/** performance.now() when it was last on screen. */
	seen: number;
	/** Removes the frame (the slot is already released). */
	suspend(): void;
}

const live = new Set<LiveSlot>();

/** Registers `slot` as live, suspending others beyond the cap. */
export function claimLive(slot: LiveSlot, max = MAX_LIVE): void {
	live.delete(slot);
	while (live.size >= max) {
		const all = [...live];
		const victim = (all.filter((s) => !s.visible).length ? all.filter((s) => !s.visible) : all).sort((a, b) => a.seen - b.seen)[0];
		live.delete(victim);
		victim.suspend();
	}
	live.add(slot);
}

export function releaseLive(slot: LiveSlot): void {
	live.delete(slot);
}

/** Live frames in this page right now. */
export function liveWidgetCount(): number {
	return live.size;
}
