/** `version` ≥ `min` (dotted numbers, missing parts are 0). */
export function atLeast(version: string | undefined, min: string): boolean {
	const parts = (v: string) => v.split('.').map((n) => parseInt(n, 10) || 0);
	const [a, b] = [parts(version ?? '0'), parts(min)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return true;
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
