/** A short name for a text: its length and an FNV-1a hash. It tells texts apart; it hides and proves nothing. */
export function fingerprint(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return `${text.length}.${(h >>> 0).toString(36)}`;
}
