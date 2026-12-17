<script lang="ts">
	import './requests.css';
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import Markdown from '../render/Markdown.svelte';
	import type { FormField, FormSpec } from '../tools/tools.ts';
	let {
		spec,
		answered,
		agent,
		onanswer
	}: { spec: FormSpec; answered?: Record<string, unknown> | null; agent: string; onanswer: (values: Record<string, unknown> | null) => void } = $props();

	const fields: FormField[] = $derived(spec.fields ?? []);
	// Values start from each field's default (snapshotted once, when the card appears).
	// svelte-ignore state_referenced_locally
	let values = $state<Record<string, unknown>>(
		Object.fromEntries((spec.fields ?? []).map((f) => [f.name, f.default ?? (f.type === 'checkbox' ? (f.options ? [] : false) : f.type === 'range' ? (f.min ?? 0) : '')]))
	);
	const SAFE_INPUT_TYPES = new Set(['text', 'number', 'date', 'time', 'color', 'email', 'url', 'tel', 'search', 'month', 'week', 'datetime-local']);
	const kind = (f: FormField) => f.type ?? (f.options ? 'select' : 'text');
	const inputType = (f: FormField) => {
		const k = kind(f);
		return SAFE_INPUT_TYPES.has(k) ? k : 'text';
	};

	function toggle(name: string, option: string, on: boolean) {
		const list = new Set((values[name] as string[]) ?? []);
		if (on) list.add(option);
		else list.delete(option);
		values[name] = [...list];
	}

	function submit(event?: Event) {
		event?.preventDefault();
		const out: Record<string, unknown> = {};
		for (const f of fields) {
			const v = values[f.name];
			out[f.name] = kind(f) === 'number' || kind(f) === 'range' ? (v === '' ? null : Number(v)) : v;
		}
		onanswer(out);
	}

	function onChoiceKey(event: KeyboardEvent) {
		if (answered !== undefined || !spec.options || fields.length) return;
		if (event.metaKey || event.ctrlKey || event.altKey || !/^[1-9]$/.test(event.key)) return;
		const idx = Number(event.key) - 1;
		if (idx < spec.options.length) {
			event.preventDefault();
			onanswer({ choice: spec.options[idx] });
		}
	}

	const t = $derived(ui($lang).cards);
	const summary = (v: unknown) => (Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? t.yes : t.no) : String(v ?? ''));
</script>

<div class="form-card demo-question" class:done={answered !== undefined}>
	<div class="head"><Icon name="list" size={15} /> {spec.title ?? t.asks(agent)}</div>
	{#if spec.message}<div class="message"><Markdown text={spec.message} /></div>{/if}

	{#if answered !== undefined}
		{#if answered === null}
			<p class="result muted">{t.dismissed}</p>
		{:else if spec.options && !fields.length}
			<p class="result">{t.youChose} <strong>{summary(answered.choice)}</strong></p>
		{:else}
			<dl class="result">
				{#each fields as f, fi (`${fi}:${f.name}`)}<dt>{f.label ?? f.name}</dt><dd>{summary(answered[f.name]) || '—'}</dd>{/each}
			</dl>
		{/if}
	{:else if spec.options && !fields.length}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="choices" onkeydown={onChoiceKey}>
			{#each spec.options as option, oi (`${oi}:${option}`)}
				<button type="button" onclick={() => onanswer({ choice: option })}>
					{#if oi < 9}<span class="choice-key">{oi + 1}</span>{/if}
					<span>{option}</span>
				</button>
			{/each}
			<button type="button" class="skip" onclick={() => onanswer(null)}>{t.skip}</button>
		</div>
	{:else}
		<form onsubmit={submit}>
			{#each fields as f, fi (`${fi}:${f.name}`)}
				<label class="field">
					<span>{f.label ?? f.name}{f.required ? ' *' : ''}</span>
					{#if kind(f) === 'textarea'}
						<textarea
							bind:value={values[f.name]}
							placeholder={f.placeholder}
							required={f.required}
							rows="3"
							onkeydown={(e) => {
								if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
									e.preventDefault();
									const form = e.currentTarget.form;
									if (form?.reportValidity()) submit();
								}
							}}
						></textarea>
					{:else if kind(f) === 'select'}
						<select bind:value={values[f.name]} required={f.required}>
							<option value="" disabled>{t.choose}</option>
							{#each f.options ?? [] as o, oi (`${oi}:${o}`)}<option value={o}>{o}</option>{/each}
						</select>
					{:else if kind(f) === 'radio'}
						<div class="group">
							{#each f.options ?? [] as o, oi (`${oi}:${o}`)}
								<label class="inline"><input type="radio" name={f.name} value={o} bind:group={values[f.name]} required={f.required} /> {o}</label>
							{/each}
						</div>
					{:else if kind(f) === 'checkbox' && f.options}
						<div class="group">
							{#each f.options as o, oi (`${oi}:${o}`)}
								<label class="inline"><input type="checkbox" checked={(values[f.name] as string[])?.includes(o)} onchange={(e) => toggle(f.name, o, e.currentTarget.checked)} /> {o}</label>
							{/each}
						</div>
					{:else if kind(f) === 'checkbox'}
						<label class="inline"><input type="checkbox" bind:checked={values[f.name] as boolean} /> {f.placeholder ?? t.yes}</label>
					{:else if kind(f) === 'range'}
						<div class="range"><input type="range" min={f.min} max={f.max} step={f.step} bind:value={values[f.name]} /><output>{values[f.name]}</output></div>
					{:else}
						<input type={inputType(f)} bind:value={values[f.name]} placeholder={f.placeholder} required={f.required} min={f.min} max={f.max} step={f.step} />
					{/if}
				</label>
			{/each}
			<div class="actions">
				{#if fields.some((f) => kind(f) === 'textarea')}
					<span class="shortcut-hint">{t.submitShortcutHint}</span>
				{/if}
				<button type="button" class="secondary" onclick={() => onanswer(null)}>{t.skip}</button>
				<button type="submit">{spec.submitLabel ?? t.send}</button>
			</div>
		</form>
	{/if}
</div>

<style>
	.message {
		margin-top: 8px;
		font-size: 14.5px;
	}
	form {
		display: grid;
		gap: 12px;
		margin-top: 12px;
	}
	.field {
		display: grid;
		gap: 5px;
		font-size: 13px;
		color: var(--muted);
	}
	.field input:not([type='radio'], [type='checkbox'], [type='range']),
	.field select,
	.field textarea {
		color: var(--text);
		background: var(--bg);
		border-radius: 8px;
		font-size: 14px;
	}
	.group {
		display: flex;
		flex-wrap: wrap;
		gap: 6px 16px;
	}
	.inline {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--text);
		font-size: 14px;
	}
	.range {
		display: flex;
		align-items: center;
		gap: 10px;
	}
	.range input {
		flex: 1;
	}
	.range output {
		color: var(--text);
		font-variant-numeric: tabular-nums;
		min-width: 3ch;
	}
	.actions,
	.choices {
		flex-wrap: wrap;
	}
	.choices {
		display: flex;
		gap: 8px;
		justify-content: flex-start;
		margin-top: 12px;
	}
	.choices button:not(.skip) {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		background: var(--text);
		border-color: var(--text);
		color: var(--bg);
	}
	.choice-key {
		font-family: var(--mono);
		font-size: 11px;
		opacity: 0.68;
	}
	.shortcut-hint {
		margin-right: auto;
		font-size: 12px;
		color: var(--muted);
	}
	.skip {
		background: transparent !important;
		color: var(--muted) !important;
		border-color: var(--line) !important;
	}
	.result {
		margin: 10px 0 0;
		font-size: 14px;
	}
	.muted {
		color: var(--muted);
	}
	dl.result {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 4px 14px;
	}
	dt {
		color: var(--muted);
	}
	dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
</style>
