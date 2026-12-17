// Exercise the production assets with system Chrome. Simulate the relay,
// clipboard and a slow camera permission prompt. No dev server, account or camera is needed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const assets = fileURLToPath(new URL('../../.svelte-kit/cloudflare/client/', import.meta.url));
const site = 'http://127.0.0.1:5280';
const headers = readFileSync(assets + '_headers', 'utf8');
const policies = new Map([...headers.matchAll(/^(\/\S*)\n(?:\s+!\s+[^\n]+\n)*\s+Content-Security-Policy: (.+)$/gm)].map(([, route, policy]) => [route, policy]));
for (const route of ['/', '/f/', '/app', '/console', '/demo']) {
	const scripts = policies.get(route)?.match(/script-src ([^;]+)/)?.[1];
	assert.ok(scripts, `${route} has a script policy`);
	assert.equal(scripts.includes('https://static.cloudflareinsights.com'), route !== '/f/', `analytics policy for ${route}`);
}
for (const doc of ['llms.txt', 'llms-full.txt']) {
	const text = readFileSync(assets + doc, 'utf8');
	assert.ok(text.includes('# webacp'), `${doc} exists and starts with webacp heading`);
	assert.ok(headers.includes(`/${doc}\n`), `_headers serves /${doc}`);
}
assert.ok(readFileSync(assets + 'llms-full.txt', 'utf8').includes('webacp: minimal client'), 'llms-full.txt embeds minimal example');
const appPolicy = policies.get('/app');
const demoPolicy = policies.get('/demo');
const consolePolicy = policies.get('/console');
const browser = await chromium.launch({ channel: 'chrome' });
try {
	const context = await browser.newContext({ viewport: { width: 320, height: 680 }, serviceWorkers: 'block' });
	const scripts = new Set();
	const errors = [];
	await context.route('**/*', (route) => {
		const { origin, pathname } = new URL(route.request().url());
		if (origin !== site) return route.abort();
		if (pathname === '/v1/pair') return route.fulfill({ json: { code: 'K7QM-2XPD', expires: Date.now() + 90_000 } });
		if (pathname === '/v1/pair/status') return route.fulfill({ json: { status: 'pending' } });
		const file = pathname === '/' ? 'index.html' : pathname === '/app' ? 'app.html' : pathname === '/demo' ? 'demo.html' : pathname === '/console' ? 'console.html' : pathname.slice(1);
		if (file !== 'index.html' && file !== 'app.html' && file !== 'demo.html' && file !== 'console.html' && !/^_app\/[\w./-]+$/.test(file)) return route.fulfill({ status: 404 });
		if (file.endsWith('.js')) scripts.add(file);
		const csp = file === 'app.html' ? appPolicy : file === 'demo.html' ? demoPolicy : file === 'console.html' ? consolePolicy : '';
		return route.fulfill({ path: assets + file, headers: csp ? { 'Content-Security-Policy': csp } : {} });
	});
	await context.addInitScript(() => {
		localStorage.setItem('webacp.relay', 'ws://' + location.host);
		Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('blocked'); } } });
		window.cameraStops = 0;
		navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => {
			window.grantCamera = () => resolve({ getTracks: () => [{ stop: () => window.cameraStops++ }] });
		});
		// Delay a valid photo result until after the scanner has been closed.
		window.closedPhotos = 0;
		window.createImageBitmap = async () => ({ close: () => window.closedPhotos++ });
		window.BarcodeDetector = class {
			static async getSupportedFormats() { return ['qr_code']; }
			detect() {
				return new Promise((resolve) => {
					window.finishScan = () => resolve([{ rawValue: 'webacp:join?invite=abcdefgh12345678&relay=wss://late.example' }]);
				});
			}
		};
		// Track the actual browser handles across client-side navigations.
		window.historyChannels = new Set();
		window.BroadcastChannel = class extends BroadcastChannel {
			constructor(name) {
				super(name);
				if (name === 'webacp-history') window.historyChannels.add(this);
			}
			close() {
				window.historyChannels.delete(this);
				super.close();
			}
		};
	});
	const page = await context.newPage();
	page.setDefaultTimeout(10_000);
	page.on('pageerror', (error) => errors.push(error.message));
	const button = (name) => page.getByRole('button', { name, exact: true });
	const connect = button('Connect your computer');
	await page.goto(site + '/app');
	// Use the same silent WAV as Speaker.unlock under the shipped policy.
	const wav = /const SILENCE =\s*'([^']+)'/.exec(readFileSync(new URL('../../src/lib/demo/voice/voice.ts', import.meta.url), 'utf8'))?.[1];
	assert.ok(wav, 'the speaker has an unlock clip');
	await page.evaluate(async (url) => {
		const clip = new Audio(url);
		await clip.play();
		clip.pause();
	}, wav);
	console.log('PASS  the demo policy permits the voice unlock clip');
	await connect.waitFor();
	const gzip = [...scripts].reduce((total, file) => total + gzipSync(readFileSync(assets + file)).length, 0);
	console.log('Initial demo JavaScript', scripts.size, 'files,', gzip, 'bytes gzipped');
	const start = await page.evaluate(() => performance.timeOrigin);
	assert.equal(await page.evaluate(() => window.historyChannels.size), 1);
	await connect.click();
	await page.getByRole('timer').filter({ hasText: /Expires in 1:/ }).waitFor();
	await button('Copy').click();
	await page.getByRole('alert').filter({ hasText: /copy it manually/ }).waitFor();
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
	await button('Cancel').click();
	await connect.waitFor();
	await button('Scan a QR code').click();
	const scanner = page.getByRole('dialog', { name: 'Scan the QR code' });
	await scanner.waitFor();
	await page.waitForFunction(() => typeof window.grantCamera === 'function');
	await scanner.locator('input[type=file]').setInputFiles({ name: 'qr.png', mimeType: 'image/png', buffer: Buffer.from('mock') });
	await page.waitForFunction(() => typeof window.finishScan === 'function');
	await scanner.getByRole('button', { name: 'Close' }).click();
	await scanner.waitFor({ state: 'hidden' });
	await page.evaluate(() => { window.grantCamera(); window.finishScan(); });
	await page.waitForFunction(() => window.cameraStops > 0 && window.closedPhotos > 0);
	assert.equal(await page.evaluate(() => window.cameraStops), 1);
	assert.equal(await page.evaluate(() => window.closedPhotos), 1);
	assert.ok(await connect.isVisible(), 'a late QR result cannot restart pairing or prompt for another relay');
	await button('Toggle the sidebar').click();
	const settingsButton = button('Settings');
	const settings = page.getByRole('dialog', { name: 'Settings' });
	const closeSettings = button('Close the settings');
	const relay = settings.getByLabel('Relay', { exact: true });
	const assertFocused = async (control) => {
		assert.ok(await control.evaluate((el) => el === document.activeElement && document.hasFocus()), `Expected focus on ${control}`);
	};
	const assertDismissed = async () => {
		await settings.waitFor({ state: 'hidden' });
		await assertFocused(settingsButton);
	};
	// A phone: the settings are the whole screen; the dialog itself takes focus (no ring on a button), Tab
	// reaches its controls, and the relay is under Advanced.
	const showRelay = async () => {
		if (!(await relay.isVisible())) await settings.getByText('Advanced', { exact: true }).click();
		await relay.waitFor();
	};
	await settingsButton.press('Enter');
	await settings.waitFor();
	await assertFocused(settings);
	assert.ok(await settings.evaluate((el) => {
		const rect = el.getBoundingClientRect();
		return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
	}), 'Settings should fit the mobile viewport');
	await page.keyboard.press('Tab');
	await assertFocused(closeSettings);
	await showRelay();
	await relay.fill('invalid');
	await button('Use').click();
	await settings.getByRole('alert').waitFor();
	await page.keyboard.press('Escape');
	await assertDismissed();
	await settingsButton.click();
	await closeSettings.click();
	await assertDismissed();
	await settingsButton.click();
	await settings.waitFor();
	await showRelay();
	await relay.fill('ws://127.0.0.1:5281');
	await button('Use').click();
	await settings.waitFor({ state: 'hidden' });
	assert.equal(await page.evaluate(() => localStorage.getItem('webacp.relay')), 'ws://127.0.0.1:5281');
	assert.equal(await page.evaluate(() => window.historyChannels.size), 1);
	await page.getByRole('complementary').getByRole('link', { name: 'webacp', exact: true }).click();
	const demo = page.getByRole('link', { name: 'Open Workspace' });
	await demo.waitFor();
	assert.equal(await page.evaluate(() => window.historyChannels.size), 0);
	await demo.click();
	await connect.waitFor();
	assert.equal(await page.evaluate(() => performance.timeOrigin), start);
	assert.equal(await page.evaluate(() => window.historyChannels.size), 1);
	await page.goto(site + '/demo?lang=zh#c=conv-1');
	await page.waitForFunction(() => location.pathname === '/app' && location.search === '?lang=zh' && location.hash === '#c=conv-1');
	await page.goto(site + '/console');
	await page.waitForFunction(() => location.pathname === '/app');
	assert.deepEqual(errors, []);
	console.log('PASS  pairing, manual copy, camera release, settings focus, relay changes, redirects and repeated app navigation');
} finally {
	await browser.close();
}
