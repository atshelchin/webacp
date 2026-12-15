// Types of the vendored layout.js (Lumen Code v1.2.2); see VENDORED.md.
export interface Layout {
	readonly X: number;
	readonly Y: number;
	readonly dataCells: number;
}

export const MIN_DIM: number;
export const MAX_DIM: number;
export const ECC_PERCENT: readonly number[];
export const MODES: readonly { id: number; name: string; bpc: number; palette: readonly (readonly number[])[] }[];
export const INK: readonly number[];
export const PAPER: readonly number[];
export function makeLayout(X: number, Y: number): Layout;
