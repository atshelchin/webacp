<script lang="ts">
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import Spinner from '../ui/Spinner.svelte';
	type Tool = { title: string; status: string; toolKind?: string; content: any[]; rawInput?: unknown };
	let { tool }: { tool: Tool } = $props();
	let open = $state(false);
	let copiedPart = $state(-1);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;
	const t = $derived(ui($lang).thread);
	const cardsText = $derived(ui($lang).cards);

	async function copyPart(i: number, text: string) {
		try {
			await navigator.clipboard?.writeText(text);
			copiedPart = i;
			clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				copiedPart = -1;
			}, 1500);
		} catch {
			// clipboard unavailable
		}
	}

	const icons: Record<string, 'file' | 'pencil' | 'trash' | 'move' | 'search' | 'terminal' | 'brain' | 'globe'> = {
		read: 'file', edit: 'pencil', delete: 'trash', move: 'move', search: 'search',
		execute: 'terminal', think: 'brain', fetch: 'globe'
	};
	const icon = $derived(icons[tool.toolKind ?? ''] ?? 'tool');
	const details = $derived.by(() => {
		// Collapsed rows only need to know whether there is anything to show.
		const parts: { label: string; text: () => string; diff?: boolean }[] = [];
		if (tool.rawInput && Object.keys(tool.rawInput as object).length) parts.push({ label: t.toolInput, text: () => JSON.stringify(tool.rawInput, null, 2) });
		for (const c of tool.content ?? []) {
			if (!open && parts.length) break;
			if (c.type === 'diff') parts.push({ label: c.path ?? 'diff', text: () => diffText(c.oldText ?? '', c.newText ?? ''), diff: true });
			else if (c.type === 'content' && c.content?.type === 'text') parts.push({ label: t.toolOutput, text: () => c.content.text });
			else if (c.type === 'terminal') parts.push({ label: t.toolTerminal, text: () => `(terminal ${c.terminalId})` });
		}
		return parts;
	});

	function diffText(before: string, after: string) {
		const a = before ? before.split('\n') : [];
		const b = after.split('\n');
		return [...a.map((l) => `- ${l}`), ...b.map((l) => `+ ${l}`)].join('\n');
	}
</script>

<div class="tool" class:open>
	<button class="row" onclick={() => (open = !open)} disabled={!details.length} aria-expanded={open}>
		<span class="icon"><Icon name={icon} size={15} /></span>
		<span class="title demo-truncate">{tool.title}</span>
		<span class="state {tool.status}">
			{#if tool.status === 'completed'}<Icon name="check" size={14} />
			{:else if tool.status === 'failed'}<Icon name="x" size={14} />
			{:else}<Spinner duration={0.8} />{/if}
		</span>
		{#if details.length}<span class="chev"><Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} /></span>{/if}
	</button>
	{#if open}
		<div class="details">
			{#each details as part, i (i)}
				<div class="part-head">
					<div class="label">{part.label}</div>
					<button
						type="button"
						class="copy-part demo-link"
						onclick={() => void copyPart(i, part.text())}
						aria-label={`${cardsText.copy} ${part.label}`}
					>
						{copiedPart === i ? cardsText.copied : cardsText.copy}
					</button>
				</div>
				<pre class:diff={part.diff}>{#each part.text().split('\n') as line, j (j)}<span class:add={part.diff && line.startsWith('+ ')} class:del={part.diff && line.startsWith('- ')}>{line}{'\n'}</span>{/each}</pre>
			{/each}
		</div>
	{/if}
</div>

<style>
	.tool {
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--bg);
		overflow: hidden;
	}
	.row {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 8px 12px;
		font-size: 13.5px;
		cursor: pointer;
	}
	.row:disabled {
		cursor: default;
	}
	.row:not(:disabled):hover {
		background: var(--hover);
	}
	.icon,
	.chev,
	.state {
		color: var(--muted);
		display: flex;
	}
	.title {
		flex: 1;
		min-width: 0;
		font-family: var(--mono);
		font-size: 12.5px;
	}
	.state.completed {
		color: var(--ok);
	}
	.state.failed {
		color: var(--bad);
	}
	.details {
		border-top: 1px solid var(--line);
		padding: 8px 12px 12px;
		background: var(--panel);
	}
	.part-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		margin: 6px 0 4px;
	}
	.label {
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--muted);
	}
	.copy-part {
		font-size: 11px;
		color: var(--muted);
		padding: 1px 6px;
		border-radius: 5px;
	}
	.copy-part:hover {
		color: var(--text);
		background: var(--hover);
		text-decoration: none;
	}
	pre {
		margin: 0;
		max-height: 280px;
		overflow: auto;
		font-family: var(--mono);
		font-size: 12px;
		line-height: 1.55;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.add {
		color: var(--ok);
	}
	.del {
		color: var(--bad);
	}
</style>
