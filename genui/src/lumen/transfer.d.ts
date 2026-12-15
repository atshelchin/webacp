// Types of the vendored transfer.js (Lumen Code v1.2.2); see VENDORED.md.
import type { Layout } from './layout.js';

export interface Prepared {
	payload: Uint8Array;
	meta: { name: string; fileSize: number; crc: number; flags: number; payloadLength: number };
}

export function preparePayload(fileBytes: Uint8Array, name: string): Promise<Prepared>;

export interface SenderOptions {
	/** 0 = C2, 1 = C4, 2 = C8 (the constructor's own default is 2). */
	mode?: number;
	/** Index into ECC_PERCENT: 0 = 10 %, 1 = 16 %, 2 = 22 %, 3 = 30 %. */
	ecc?: number;
	X?: number;
	Y?: number;
	tid?: number;
}

export class Sender {
	constructor(prepared: Prepared, options?: SenderOptions);
	readonly mode: number;
	readonly ecc: number;
	readonly tid: number;
	readonly T: number;
	readonly n: number;
	readonly nsym: number;
	readonly perFrame: number;
	readonly layout: Layout;
	readonly K: number;
	resize(X: number, Y: number): void;
	bytesPerFrame(): number;
	nextFrame(): { cells: Uint8Array; layout: Layout; seq: number };
}

export interface ReceiverLimits {
	maxSize?: number;
	maxKept?: number;
	maxTransfers?: number;
}

export interface Progress {
	tid: number;
	T: number;
	state: 'collecting' | 'receiving' | 'refused' | 'complete';
	name: string | null;
	size: number | null;
	payloadLength: number | null;
	received: number;
	needed: number | null;
	blocks: number | null;
	done: boolean;
}

export type PushAction = 'discard' | 'keep' | 'add' | 'accept' | 'refuse';

export class Receiver {
	constructor(limits?: ReceiverLimits);
	readonly limits: Required<ReceiverLimits>;
	push(bytes: Uint8Array): Promise<PushAction>;
	progress(): Progress | null;
	tryFinish(): Promise<{ name: string; bytes: Uint8Array } | { error: 'checksum'; name: string } | null>;
}

export const RECEIVER_LIMITS: Required<ReceiverLimits>;
export const FLAG_DEFLATE: number;
export const MAX_BLOCK_SYMBOLS: number;
