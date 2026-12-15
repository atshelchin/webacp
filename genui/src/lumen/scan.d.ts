// Types of the vendored scan.js (Lumen Code v1.2.2); see VENDORED.md.
export interface ScanImage {
	width: number;
	height: number;
	data: Uint8ClampedArray | Uint8Array;
}

export interface Codeword {
	index: number;
	ok: boolean;
	skipped?: boolean;
	corrected: number;
	bytes: Uint8Array | null;
}

export interface ScanStats {
	cellPx: number;
	corners: [number, number][];
	markers?: number;
	cornerFound?: boolean;
	cwOk: number;
	cwTotal: number;
	cwCount: number;
	corrected: number;
}

export type ScanOutcome =
	| {
			ok: true;
			skipped?: boolean;
			headerReused?: boolean;
			header: { mode: number; X: number; Y: number; n: number; nsym: number; seq: number };
			frameKey: string | null;
			codewords: Codeword[];
			stats: ScanStats;
	  }
	| { ok: false; reason: string; candidates?: number };

export class Scanner {
	scan(img: ScanImage, opts?: { skip?: Record<string, number[]> }): ScanOutcome;
}
