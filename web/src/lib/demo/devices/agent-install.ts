// Where to get each built-in agent, shown when the person picks one this
// computer does not have. Display copy only: `available` stays the device's
// truth. Keyed by id; an unknown or custom agent falls back to its command.

export type InstallGuide = { site?: string; command?: string; note?: string };

const guides: Record<string, InstallGuide> = {
	claude: { site: 'https://docs.anthropic.com/en/docs/claude-code', command: 'npm i -g @anthropic-ai/claude-code', note: 'Then run `claude` once to sign in.' },
	codex: { site: 'https://github.com/openai/codex', command: 'npm i -g @openai/codex', note: 'Then run `codex login`.' },
	goose: { site: 'https://block.github.io/goose/', note: 'Install goose, then run `goose configure`.' },
	opencode: { site: 'https://opencode.ai', command: 'npm i -g opencode-ai' },
	grok: { site: 'https://x.ai', note: 'Install the Grok Build CLI, then sign in.' },
	antigravity: { site: 'https://antigravity.google', note: 'Install Antigravity, then sign in.' },
	cursor: { site: 'https://cursor.com/cli', note: 'Install the Cursor CLI, then run `cursor-agent login`.' },
	codebuddy: { site: 'https://www.codebuddy.ai', note: 'Install CodeBuddy Code, run it once, then type `/login`.' },
	deepseek: { site: 'https://www.deepseek.com', note: 'Install DeepSeek Harness, then sign in.' }
};

/** How to install `id` on this computer, or a plain note for unknown agents. */
export function installGuide(id: string, command?: string): InstallGuide {
	const known = guides[id];
	if (known) return known;
	return {
		note: command
			? `Make sure \`${command}\` is installed on this computer, or change its command in config.toml.`
			: 'Install this agent on the computer, then try again.'
	};
}
