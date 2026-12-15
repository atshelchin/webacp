// The demo warms up the selected agent as soon as it connects. Use the
// repository's local agent even for tests that never send it a prompt.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
