// Where to get each built-in agent, shown when the person picks one the computer
// lacks. Display copy only: `available` stays the device's truth.

/** How to get an agent the computer lacks (display copy). */
export interface InstallGuide {
	site?: string;
	command?: string;
	note?: string;
}

const guides: Record<string, InstallGuide> = {
	claude: { site: 'https://docs.anthropic.com/en/docs/claude-code', command: 'npm i -g @anthropic-ai/claude-code', note: 'Then run `claude` once to sign in.' },
	codex: { site: 'https://github.com/openai/codex', command: 'npm i -g @openai/codex', note: 'Then run `codex login`.' },
	antigravity: { site: 'https://antigravity.google', note: 'Install Antigravity, then sign in.' },
	opencode: { site: 'https://opencode.ai', command: 'npm i -g opencode-ai' },
	goose: { site: 'https://block.github.io/goose/', note: 'Install goose, then run `goose configure`.' },
	grok: { site: 'https://x.ai', note: 'Install the Grok Build CLI, then sign in.' },
	deepseek: { site: 'https://www.deepseek.com', note: 'Install DeepSeek Harness, then sign in.' },
	codebuddy: { site: 'https://www.workbuddy.ai', command: 'npm i -g @tencent-ai/codebuddy-code', note: 'Install WorkBuddy Code (formerly CodeBuddy Code), run `codebuddy` once, then type `/login`.' },
};

/** How to install `id` on the computer, or a plain note for unknown agents. */
export function installGuide(id: string, command?: string): InstallGuide {
	const known = Object.hasOwn(guides, id) ? guides[id] : undefined;
	if (known) return known;
	return {
		note: command ? `Make sure \`${command}\` is installed on this computer, or change its command in config.toml.` : 'Install this agent on the computer, then try again.',
	};
}
