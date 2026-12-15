// Bottom sheets on phones (the options panel, the folder picker, the attach sheet).

/** Phones: panels open as bottom sheets. */
export const PHONE = '(max-width: 640px)';

/** A bottom sheet follows a downward drag on its handle and closes past 80 px. */
export function dragToClose(sheet: HTMLElement, handle: HTMLElement, close: () => void) {
	let start = -1;
	handle.addEventListener('pointerdown', (e) => {
		start = e.clientY;
		handle.setPointerCapture(e.pointerId);
	});
	handle.addEventListener('pointermove', (e) => {
		if (start < 0) return;
		sheet.style.transform = `translateY(${Math.max(0, e.clientY - start)}px)`;
	});
	const end = (e: PointerEvent) => {
		if (start < 0) return;
		const moved = e.clientY - start;
		start = -1;
		sheet.style.transform = '';
		if (moved > 80) close();
	};
	handle.addEventListener('pointerup', end);
	handle.addEventListener('pointercancel', end);
}
