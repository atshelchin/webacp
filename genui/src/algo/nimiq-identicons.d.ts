// @nimiq/identicons ships no types. Its "browser" entry fetches the artwork from a URL;
// the bundled build imported here carries it inline (no network).
declare module '@nimiq/identicons/dist/identicons.bundle.min.js' {
	export default class Identicons {
		static svg(text: string): Promise<string>;
		static toDataUrl(text: string): Promise<string>;
		static placeholder(color?: string, strokeWidth?: number): string;
		static placeholderToDataUrl(color?: string, strokeWidth?: number): string;
	}
	export function makeHash(text: string): string;
	export function hashToIndices(main: string, background: string, accent: string): { main: number; background: number; accent: number };
	export function getBackgroundColorName(text: string): string;
	export const colorNames: string[];
	export const colors: string[];
	export const backgroundColors: string[];
}
