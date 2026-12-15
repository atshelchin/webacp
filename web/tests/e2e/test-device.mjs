// The demo warms up the selected agent as soon as it connects. Use the
// repository's local agent even for tests that never send it a prompt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export { setTimeout as sleep } from 'node:timers/promises';

export function testDevice(name, agent = fileURLToPath(new URL('../../../tests/e2e/fake-agent.mjs', import.meta.url))) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-${name}-`));
	const logFile = path.join(home, 'agent.jsonl');
	fs.writeFileSync(path.join(home, 'config.toml'), [
		'auto_update = false',
		'apps_dir = ' + JSON.stringify(path.join(home, 'apps')),
		...(name === 'demo' ? ['park_minutes = 1', '[memory]', 'agent = "fake"'] : []),
		'[[agents]]', 'id = "fake"', 'name = "Fake"', 'command = "node"',
		'args = ' + JSON.stringify([agent]),
		'env = { FAKE_AGENT_LOG = ' + JSON.stringify(logFile) + ' }'
	].join('\n'));
	return { home, logFile, env: { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info' } };
}

export function useTestAgent(context, relay) {
	return context.addInitScript((relay) => {
		localStorage.setItem('webacp.relay', relay);
		localStorage.setItem('webacp.agent', 'fake');
	}, relay);
}

export let failures = 0;
export const check = (ok, what, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && extra !== '' ? `  (${extra})` : ''}`);
	if (!ok) failures++;
};

export function finish() {
	console.log(failures ? `${failures} FAILED` : 'all passed');
	process.exit(failures ? 1 : 0);
}

export function agentLog(file) {
	if (!fs.existsSync(file)) return [];
	const contents = fs.readFileSync(file, 'utf8').trim();
	return contents ? contents.split('\n').map((line) => JSON.parse(line)) : [];
}
