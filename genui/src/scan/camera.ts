// The camera for the scanner: opening it (rear camera, 1920 × 1080 ideal), telling why it
// failed, the main camera of each side, torch, and holding a short exposure for Lumen Codes
// where that was measured to be needed (Chrome on Android; see the reference receiver).

export type CameraProblem = 'insecure' | 'unsupported' | 'denied' | 'notfound' | 'busy' | 'failed';

export class CameraError extends Error {
	constructor(readonly problem: CameraProblem, cause?: unknown) {
		super(`camera: ${problem}`);
		if (cause !== undefined) this.cause = cause;
	}
}

export function problemOf(e: unknown): CameraProblem {
	if (e instanceof CameraError) return e.problem;
	const name = (e as { name?: string } | null)?.name;
	if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied';
	if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return 'notfound';
	if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
	return 'failed';
}

/** Video input devices and, where their labels tell (Chrome on Android: "camera 0, facing back"),
 * the main camera of each side: the lowest number. Other browsers choose well by themselves. */
export async function listCameras(): Promise<{ all: MediaDeviceInfo[]; back?: string; front?: string }> {
	let all: MediaDeviceInfo[] = [];
	try {
		all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
	} catch {
		return { all };
	}
	const best: Record<string, { id: string; n: number }> = {};
	for (const d of all) {
		const m = /camera2?\s+(\d+),\s*facing\s+(back|front)/i.exec(d.label);
		if (!m || !d.deviceId) continue;
		const side = m[2].toLowerCase();
		const n = Number(m[1]);
		if (!best[side] || n < best[side].n) best[side] = { id: d.deviceId, n };
	}
	return { all, back: best.back?.id, front: best.front?.id };
}

export async function openCamera(deviceId?: string): Promise<MediaStream> {
	if (!globalThis.isSecureContext) throw new CameraError('insecure');
	if (!navigator.mediaDevices?.getUserMedia) throw new CameraError('unsupported');
	const size = { width: { ideal: 1920 }, height: { ideal: 1080 } };
	const video: MediaTrackConstraints = deviceId ? { deviceId: { exact: deviceId }, ...size } : { facingMode: { ideal: 'environment' }, ...size };
	try {
		return await navigator.mediaDevices.getUserMedia({ video, audio: false });
	} catch (e) {
		// a camera opened right after another was closed can fail once (Android): try again
		if (problemOf(e) === 'busy') {
			await new Promise((r) => setTimeout(r, 500));
			try {
				return await navigator.mediaDevices.getUserMedia({ video, audio: false });
			} catch (e2) {
				throw new CameraError(problemOf(e2), e2);
			}
		}
		throw new CameraError(problemOf(e), e);
	}
}

export function stopStream(stream: MediaStream | null | undefined): void {
	if (stream) for (const t of stream.getTracks()) t.stop();
}

type Caps = MediaTrackCapabilities & { torch?: boolean; exposureMode?: string[]; exposureTime?: { min: number; max: number }; iso?: { min: number; max: number }; focusMode?: string[] };

export function capabilities(track: MediaStreamTrack): Caps {
	try {
		return (track.getCapabilities?.() ?? {}) as Caps;
	} catch {
		return {};
	}
}

export async function setTorch(track: MediaStreamTrack, on: boolean): Promise<boolean> {
	try {
		await track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] });
		return true;
	} catch {
		return false;
	}
}

/** Continuous focus where offered. */
export function prepareTrack(track: MediaStreamTrack): void {
	const caps = capabilities(track);
	if (caps.focusMode?.includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] }).catch(() => {});
}

/**
 * A screen in a room makes the camera expose for a whole frame period, so every capture blends
 * two sender frames and nothing decodes (measured on Chrome for Android). Where the camera offers
 * a manual exposure time, and not in WebKit (tuned without one; not measured), it is held at
 * about a sixteenth of the sender's frame while a code is in view, and given back three seconds
 * after the code has left. Units: exposureTime is in 100 µs.
 */
export class ExposureHold {
	#track: MediaStreamTrack;
	#caps: Caps | null;
	#on = false;
	#busy = false;
	#lastAt = 0;
	#located: number[] = [];
	#lastLocated = 0;

	constructor(track: MediaStreamTrack) {
		this.#track = track;
		const caps = capabilities(track);
		const vendor = globalThis.navigator?.vendor ?? '';
		const manual = !/apple/i.test(vendor) && !!caps.exposureMode?.includes('manual') && !!caps.exposureTime && caps.exposureTime.max > caps.exposureTime.min;
		this.#caps = manual ? caps : null;
	}

	get active(): boolean {
		return this.#on;
	}

	/** Call after every scan; `located`: a code was found (header read or not). */
	note(located: boolean, senderFps: number): void {
		if (!this.#caps) return;
		const now = performance.now();
		if (located) {
			this.#located.push(now);
			while (now - this.#located[0] > 1000) this.#located.shift();
			if (this.#located.length >= 6) this.#lastLocated = now;
		}
		if (this.#busy || now - this.#lastAt < 700) return;
		const inView = now - this.#lastLocated < 3000;
		if (inView === this.#on) return;
		this.#lastAt = now;
		const caps = this.#caps;
		const clamp = (v: number, c: { min: number; max: number }) => Math.min(c.max, Math.max(c.min, v));
		const set: Record<string, unknown> = {};
		if (inView) {
			const time = clamp(senderFps > 0 ? Math.min(25, Math.max(10, 625 / senderFps)) : 25, caps.exposureTime!);
			set.exposureMode = 'manual';
			set.exposureTime = time;
			if (caps.iso) set.iso = Math.round(clamp((800 * 20) / time, caps.iso));
		} else set.exposureMode = 'continuous';
		this.#busy = true;
		this.#track
			.applyConstraints({ advanced: [set as MediaTrackConstraintSet] })
			.then(() => (this.#on = inView))
			.catch(() => (this.#caps = null))
			.finally(() => (this.#busy = false));
	}
}
