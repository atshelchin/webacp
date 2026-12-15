// Exercise the production assets with system Chrome. Simulate the relay,
// clipboard and a slow camera permission prompt. No dev server, account or camera is needed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const assets = fileURLToPath(new URL('../../.svelte-kit/cloudflare/client/', import.meta.url));
const site = 'http://127.0.0.1:5280';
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
		const file = pathname === '/' ? 'index.html' : pathname === '/demo' ? 'demo.html' : pathname.slice(1);
		if (file !== 'index.html' && file !== 'demo.html' && !/^_app\/[\w./-]+$/.test(file)) return route.fulfill({ status: 404 });
		if (file.endsWith('.js')) scripts.add(file);
		return route.fulfill({ path: assets + file });
	});
	await context.addInitScript(() => {
		localStorage.setItem('webacp.relay', 'ws://' + location.host);
		Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('blocked'); } } });
		window.cameraStops = 0;
		navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => {
			window.grantCamera = () => resolve({ getTracks: () => [{ stop: () => window.cameraStops++ }] });
		});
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
	await page.goto(site + '/demo');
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
	await scanner.getByRole('button', { name: 'Close' }).click();
	await scanner.waitFor({ state: 'hidden' });
	await page.evaluate(() => window.grantCamera());
	await page.waitForFunction(() => window.cameraStops > 0);
	assert.equal(await page.evaluate(() => window.cameraStops), 1);
	await button('Toggle the sidebar').click();
	await button('Settings').click();
	await page.getByRole('dialog', { name: 'Settings' }).waitFor();
	const relay = page.getByLabel('Relay', { exact: true });
	await relay.fill('invalid');
	await button('Use').click();
	await page.getByRole('dialog').getByRole('alert').waitFor();
	await page.keyboard.press('Escape');
	await page.getByRole('dialog').waitFor({ state: 'hidden' });
	await button('Settings').click();
	await relay.fill('ws://127.0.0.1:5281');
	await button('Use').click();
	await page.getByRole('dialog').waitFor({ state: 'hidden' });
	assert.equal(await page.evaluate(() => localStorage.getItem('webacp.relay')), 'ws://127.0.0.1:5281');
	assert.equal(await page.evaluate(() => window.historyChannels.size), 1);
	await page.getByRole('link', { name: 'webacp', exact: true }).click();
	const demo = page.getByRole('link', { name: 'Try the demo' });
	await demo.waitFor();
	assert.equal(await page.evaluate(() => window.historyChannels.size), 0);
	await demo.click();
	await connect.waitFor();
	assert.equal(await page.evaluate(() => performance.timeOrigin), start);
	assert.equal(await page.evaluate(() => window.historyChannels.size), 1);
	assert.deepEqual(errors, []);
	console.log('PASS  pairing, manual copy, camera release, relay changes and repeated demo navigation');
} finally {
	await browser.close();
}
