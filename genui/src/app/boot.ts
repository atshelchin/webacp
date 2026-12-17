// Runs before the first paint (a classic script in the app's <head>, added by build.ts):
// the appearance this browser chose last (main.ts keeps it under `genui:boot`), so the
// page never flashes the other scheme; and, for a page that was in Chinese, its strings'
// chunk requested now, beside the entry (build.ts defines the URLs). Tiny on purpose: it
// blocks parsing.
declare const __PRELOAD_ZH__: string[];
try {
	const boot = JSON.parse(localStorage.getItem('genui:boot') ?? 'null');
	const theme = boot?.theme;
	if (theme === 'light' || theme === 'dark') {
		document.documentElement.dataset.theme = theme;
		// The browser's bar in the chosen scheme too (theme.ts PAGE_BACKGROUND).
		for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = theme === 'dark' ? '#121214' : '#f9f8f6';
	}
	if (boot?.lang === 'zh' && typeof __PRELOAD_ZH__ !== 'undefined') {
		for (const href of __PRELOAD_ZH__) {
			const link = document.createElement('link');
			link.rel = 'modulepreload';
			link.crossOrigin = 'anonymous';
			link.href = href;
			document.head.append(link);
		}
	}
} catch {
	// no storage: the system scheme
}
