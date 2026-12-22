/** `version` ≥ `min` (dotted numbers, missing parts are 0). */
export function atLeast(version: string | undefined, min: string): boolean {
	const parts = (v: string) => v.split('.').map((n) => parseInt(n, 10) || 0);
	const [a, b] = [parts(version ?? '0'), parts(min)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return true;
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A path without the line number an agent may put after it (`src/a.rs:12`, `a.md#L3-L9`). */
export const withoutLine = (path: string) => path.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/, '').replace(/(?<=[^\s:]):\d+(?::\d+)?$/, '');

/** That line number (the first, of a range), if there is one. */
export const lineOf = (path: string): number | undefined => {
	const line = /^(?:#L|:)(\d{1,7})/.exec(path.slice(withoutLine(path).length))?.[1];
	return line && Number(line) > 0 ? Number(line) : undefined;
};
