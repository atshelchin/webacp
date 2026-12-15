<script lang="ts">
	import Icon from '../ui/Icon.svelte';
	type Tool = { title: string; status: string; toolKind?: string; content: any[]; rawInput?: unknown };
	let { tool }: { tool: Tool } = $props();
	let open = $state(false);

	const icons: Record<string, 'file' | 'pencil' | 'trash' | 'move' | 'search' | 'terminal' | 'brain' | 'globe'> = {
		read: 'file', edit: 'pencil', delete: 'trash', move: 'move', search: 'search',
		execute: 'terminal', think: 'brain', fetch: 'globe'
	};
	const icon = $derived(icons[tool.toolKind ?? ''] ?? 'tool');
	const details = $derived.by(() => {
		const parts: { label: string; text: string; diff?: boolean }[] = [];
		for (const c of tool.content ?? []) {
			if (c.type === 'diff') parts.push({ label: c.path ?? 'diff', text: diffText(c.oldText ?? '', c.newText ?? ''), diff: true });
			else if (c.type === 'content' && c.content?.type === 'text') parts.push({ label: 'Output', text: c.content.text });
			else if (c.type === 'terminal') parts.push({ label: 'Terminal', text: `(terminal ${c.terminalId})` });
		}
		if (tool.rawInput && Object.keys(tool.rawInput as object).length) parts.unshift({ label: 'Input', text: JSON.stringify(tool.rawInput, null, 2) });
		return parts;
	});

	function diffText(before: string, after: string) {
		const a = before ? before.split('\n') : [];
		const b = after.split('\n');
		if (!a.length) return b.map((l) => `+ ${l}`).join('\n');
		return [...a.map((l) => `- ${l}`), ...b.map((l) => `+ ${l}`)].join('\n');
	}
</script>

<div class="tool" class:open>
	<button class="row" onclick={() => (open = !open)} disabled={!details.length} aria-expanded={open}>
		<span class="icon"><Icon name={icon} size={15} /></span>
		<span class="title">{tool.title}</span>
		<span class="state {tool.status}">
			{#if tool.status === 'completed'}<Icon name="check" size={14} />
			{:else if tool.status === 'failed'}<Icon name="x" size={14} />
			{:else}<span class="spinner"></span>{/if}
		</span>
		{#if details.length}<span class="chev"><Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} /></span>{/if}
	</button>
	{#if open}
		<div class="details">
			{#each details as part, i (i)}
				<div class="label">{part.label}</div>
				<pre class:diff={part.diff}>{#each part.text.split('\n') as line, j (j)}<span class:add={part.diff && line.startsWith('+ ')} class:del={part.diff && line.startsWith('- ')}>{line}{'\n'}</span>{/each}</pre>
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
	.icon {
		color: var(--muted);
		display: flex;
	}
	.title {
		flex: 1;
		min-width: 0;
		font-family: var(--mono);
		font-size: 12.5px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.state {
		display: flex;
		color: var(--muted);
	}
	.state.completed {
		color: var(--ok);
	}
	.state.failed {
		color: var(--bad);
	}
	.chev {
		color: var(--muted);
		display: flex;
	}
	.spinner {
		width: 12px;
		height: 12px;
		border: 2px solid var(--line);
		border-top-color: var(--accent);
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}
	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}
	.details {
		border-top: 1px solid var(--line);
		padding: 8px 12px 12px;
		background: var(--panel);
	}
	.label {
		font-size: 11px;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--muted);
		margin: 6px 0 4px;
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
