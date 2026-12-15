// Types of the vendored render.js (Lumen Code v1.2.2); see VENDORED.md.
import type { Layout } from './layout.js';

export class Renderer {
	/** `s`: device pixels per cell; `quiet`: quiet zone in cells (default 2). */
	constructor(layout: Layout, mode: number, s: number, quiet?: number);
	readonly width: number;
	readonly height: number;
	/** Packed little-endian RGBA of the ink colour. */
	readonly ink: number;
	/** Full-resolution frame into a Uint32Array view over RGBA pixels. */
	draw(cells: Uint8Array, out: Uint32Array): void;
	/** Opaque static layer with transparent data-cell interiors (GPU compositing path). */
	maskLayer(): Uint32Array;
	/** One pixel per cell, (X + 2q) × (Y + 2q). */
	cellPixels(cells: Uint8Array, out: Uint32Array): void;
}
