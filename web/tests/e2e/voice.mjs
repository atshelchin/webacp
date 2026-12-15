// No speech on the computer yet (webacp 0.10 or later without a language installed): the demo downloads nothing into
// the browser. A voice message from Chrome's fake microphone (fixtures/zh.wav) goes to the agent as a recording the
// computer keeps, the page asks the computer to get speech, and the voice settings say so. Real relay, real `webacp`
// (copied alone, so it has no speech program beside it, and pointed at a release that does not exist, so getting
// speech fails at once instead of downloading), the fake agent.
//
//   node tests/e2e/voice.mjs <webacp> <root> <fake-agent.mjs>      (DEMO_URL, RELAY as in demo.mjs)
import { check } from './test-device.mjs';
import { recordVoice } from './test-voice.mjs';

const [built, root, fake] = process.argv.slice(2);
await recordVoice({ built, root, fake }, async ({ page, prompts, fetched }) => {
	const asked = await page.getByText(/Getting speech for/).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
	check(asked, 'the page asks the computer to get speech');
	await page.getByText('done', { exact: true }).first().waitFor({ timeout: 60000 }).catch(() => {});
	const told = prompts().at(-1)?.text ?? '';
	check(/voice message/i.test(told) && /\.wav/.test(told), 'the agent gets the recording, kept on the computer', told.slice(-200));
	const failed = await page.getByText(/Could not get speech/).first().waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
	check(failed, 'getting speech that cannot be had says so');
	await page.getByRole('button', { name: 'Settings' }).click();
	const install = page.getByRole('button', { name: 'Install' }).first();
	check(await install.waitFor({ timeout: 10000 }).then(() => true).catch(() => false), 'the voice settings offer each language to install on the computer');
	check(fetched.length === 0, 'the browser downloaded no speech model', fetched.slice(0, 2).join(' '));
});
