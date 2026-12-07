<script lang="ts">
	import { tick } from 'svelte';
	import { WebAcp, RpcError, type DeviceStatus } from '#lib/webacp.ts';
	import {
		type Device,
		type Pairing,
		connectUrl,
		forgetPairing,
		installCommands,
		loadPairing,
		pairingStatus,
		presence,
		savePairing,
		startPairing
	} from '#lib/pairing.ts';
	import { checkCode } from '#lib/e2e.ts';

	// ---- Connection -------------------------------------------------------
	const DEFAULT_RELAY = import.meta.env.DEV ? 'ws://127.0.0.1:8787' : 'wss://relay.webacp.dev';
	let relay = $state(localStorage.getItem('webacp.relay') ?? DEFAULT_RELAY);
	let status = $state<DeviceStatus>('closed');
	let encrypted = $state(false);
	let conn: WebAcp | null = null;

	// ---- Pairing ----------------------------------------------------------
	let pairing = $state<Pairing | null>(null);
	let pairCode = $state('');
	let pairState = $state<'idle' | 'starting' | 'waiting' | 'ended'>('idle');
	let pairNote = $state('');
	let pairRun = 0;
	/** Pairing one more device (the page already has one). */
	let adding = $state(false);
	let checkNotice = $state('');
	let online = $state<Record<string, boolean | undefined>>({});
	const commands = $derived(pairCode ? installCommands(relay, pairCode) : null);
	const device = $derived(pairing?.devices.find((d) => d.id === pairing?.current));
	const snapshot = () => $state.snapshot(pairing) as Pairing;
	let copied = $state('');

	type AgentInfo = { id: string; name: string; available: boolean; deniedModes: string[] };
	type Parked = { run: number; agent: string; sessions: string[]; parkedSeconds: number };
	type DeviceInfo = { device: string; name: string; version: string; agents: AgentInfo[]; roots: string[]; parked: Parked[] };
	let info = $state<DeviceInfo | null>(null);

	// ---- Session ----------------------------------------------------------
	let agentId = $state('');
	let cwd = $state('');
	let phase = $state<'idle' | 'starting' | 'ready'>('idle');
	let sessionId = '';
	type Mode = { id: string; name: string; description?: string };
	let modes = $state<{ current: string; available: Mode[] } | null>(null);
	let agentName = $state('');

	type Item =
		| { kind: 'user' | 'agent' | 'thought'; text: string }
		| { kind: 'tool'; id: string; title: string; status: string; toolKind?: string }
		| { kind: 'notice'; text: string; tone: 'info' | 'error' };
	let items = $state<Item[]>([]);
	let busy = $state(false);
	let draft = $state('');
	let transcript: HTMLElement | undefined = $state();

	// ---- Permission requests (answered here, in the browser) --------------
	type PermissionOption = { optionId: string; name: string; kind: string };
	type Permission = {
		id: number | string;
		title: string;
		options: PermissionOption[];
		resolve: (result: unknown) => void;
	};
	let permissions = $state<Permission[]>([]);

	// ---- Tools this page offers the agent ---------------------------------
	let note = $state('Launch moved to March 3.\nOwner: Lin. Budget: 12k.');
	let toolLog = $state<{ name: string; args: string; at: string }[]>([]);
	let toasts = $state<{ id: number; text: string }[]>([]);
	let toastId = 0;

	const tools = [
		{
			name: 'get_page_note',
			description: 'Read the note the person has open in this web page.',
			inputSchema: { type: 'object', properties: {} }
		},
		{
			name: 'show_toast',
			description: 'Show a short message to the person in this web page.',
			inputSchema: {
				type: 'object',
				properties: { message: { type: 'string', description: 'At most one sentence.' } },
				required: ['message']
			}
		}
	];

	async function runTool(name: string, args: any) {
		toolLog.unshift({ name, args: JSON.stringify(args ?? {}), at: new Date().toLocaleTimeString() });
		if (name === 'get_page_note') return { content: [{ type: 'text', text: note }] };
		if (name === 'show_toast') {
			const id = ++toastId;
			toasts.push({ id, text: String(args?.message ?? '') });
			setTimeout(() => (toasts = toasts.filter((t) => t.id !== id)), 5000);
			return { content: [{ type: 'text', text: 'Shown.' }] };
		}
		throw new RpcError(-32601, `No tool ${name}`);
	}

	// ---- Wiring -----------------------------------------------------------
	/** Load this relay's pairing; connect if a device approved it. */
	async function init() {
		localStorage.setItem('webacp.relay', relay);
		conn?.close();
		conn = null;
		status = 'closed';
		pairCode = '';
		pairState = 'idle';
		adding = false;
		pairing = (await loadPairing(relay)) ?? null;
		if (pairing && !pairing.current) pairing.current = pairing.devices[0]?.id;
		if (device) await connect();
		refreshPresence();
	}

	async function refreshPresence() {
		if (!pairing) return;
		const current = snapshot();
		for (const d of current.devices) online[d.id] = await presence(current, d.id);
	}
	setInterval(refreshPresence, 20_000);

	async function beginPairing() {
		const run = ++pairRun;
		pairState = 'starting';
		pairNote = '';
		try {
			// The same key pairs every device of this page.
			const started = await startPairing(relay, 'webacp demo', pairing ? snapshot() : undefined);
			if (run !== pairRun) return;
			pairCode = started.code;
			pairState = 'waiting';
			while (run === pairRun) {
				await new Promise((r) => setTimeout(r, 2000));
				if (run !== pairRun) return;
				const answer = await pairingStatus(started.pairing, started.code);
				if (answer.status === 'pending') continue;
				pairCode = '';
				if (answer.status === 'approved') {
					const added: Device = { id: answer.device, name: answer.deviceName, pub: answer.devicePub };
					const devices = started.pairing.devices.filter((d) => d.id !== added.id).concat(added);
					pairing = { ...started.pairing, devices, current: added.id };
					await savePairing(snapshot());
					pairState = 'idle';
					adding = false;
					items = [];
					checkNotice = added.pub
						? `Paired with ${added.name ?? added.id}. Check code ${await checkCode(started.pairing.key, added.pub)}: the terminal shows the same six digits.`
						: `Paired with ${added.name ?? added.id}.`;
					await connect();
					refreshPresence();
				} else {
					pairState = 'ended';
					pairNote = answer.status === 'rejected' ? 'The pairing was declined on the device.' : 'The code expired.';
				}
				return;
			}
		} catch (error) {
			if (run === pairRun) {
				pairState = 'ended';
				pairNote = message(error);
			}
		}
	}

	/** Drop the current device from this page (pair it again to come back). */
	async function forget() {
		pairRun++;
		conn?.close();
		conn = null;
		info = null;
		status = 'closed';
		items = [];
		modes = null;
		phase = 'idle';
		await dropDevice(pairing?.current);
	}

	async function dropDevice(id: string | undefined) {
		if (!pairing) return;
		pairing.devices = pairing.devices.filter((d) => d.id !== id);
		if (pairing.devices.length === 0) {
			await forgetPairing(relay);
			pairing = null;
			return;
		}
		pairing.current = pairing.devices[0].id;
		await savePairing(snapshot());
		await connect();
	}

	/** The device's name; with the start of its id when two share a name. */
	function deviceLabel(d: Device) {
		const name = d.name ?? d.id.slice(0, 8);
		const twins = pairing?.devices.filter((o) => (o.name ?? o.id.slice(0, 8)) === name).length ?? 0;
		return twins > 1 ? `${name} · ${d.id.slice(0, 4)}` : name;
	}

	async function selectDevice(id: string) {
		if (!pairing || id === pairing.current) return;
		pairing.current = id;
		await savePairing(snapshot());
		items = [];
		await connect();
	}

	async function copy(text: string) {
		await navigator.clipboard.writeText(text);
		copied = text;
		setTimeout(() => (copied = ''), 1500);
	}

	async function connect() {
		conn?.close();
		info = null;
		phase = 'idle';
		modes = null;
		encrypted = false;
		const target = device;
		if (!pairing || !target) return;
		const current = snapshot();
		const mine = new WebAcp({
			url: await connectUrl(current, target.id),
			// End to end whenever the page knows the device's key.
			e2e: target.pub ? { signingKey: current.keys.privateKey, device: target.id, devicePub: target.pub } : undefined,
			onStatus: (next, detail) => {
				if (conn !== mine) return;
				status = next;
				encrypted = mine.encrypted;
				if (next === 'online') online[target.id] = true;
				if (next === 'online' && !info) loadInfo();
				if (next === 'closed') {
					phase = 'idle';
					busy = false;
					dropPermissions();
					if (detail?.code === 4003) {
						// This device no longer knows this page: drop it.
						info = null;
						items = [];
						modes = null;
						pairNote = `${target.name ?? target.id}: ${detail.reason}`;
						pairState = 'ended';
						dropDevice(target.id);
					} else if (detail && detail.code !== 1000 && detail.code !== 1005) {
						notice(`Disconnected (${detail.code}${detail.reason ? `: ${detail.reason}` : ''})`, 'error');
					}
				}
			},
			onRequest: (method, params, id) => {
				if (method === 'session/request_permission') {
					return new Promise((resolve) =>
						permissions.push({
							id,
							title: params.toolCall?.title ?? 'The agent wants to act',
							options: params.options,
							resolve
						})
					);
				}
				if (method === '_webacp/tools/call') return runTool(params.name, params.arguments);
				return Promise.reject(new RpcError(-32601, `${method} is not handled by this page`));
			},
			onNotification: (method, params) => {
				if (conn !== mine) return;
				if (method === 'session/update') onUpdate(params.update);
				else if (method === '_webacp/permission_expired')
					permissions = permissions.filter((p) => p.id !== params.id);
				else if (method === '_webacp/tools/cancel')
					toolLog.unshift({ name: '(cancelled by the agent)', args: params.id, at: new Date().toLocaleTimeString() });
				else if (method === '_webacp/agent_exited') {
					phase = 'idle';
					busy = false;
					dropPermissions();
					const tail = (params.stderr ?? []).slice(-3).join('\n');
					notice(`${params.agent} exited (code ${params.code ?? '?'})${tail ? `\n${tail}` : ''}`, 'error');
				}
			}
		});
		conn = mine;
	}

	async function loadInfo() {
		try {
			const loaded = await conn!.request<DeviceInfo>('_webacp/info');
			info = loaded;
			if (!loaded.agents.some((a) => a.id === agentId && a.available))
				agentId = loaded.agents.find((a) => a.available)?.id ?? '';
			if (!cwd || !loaded.roots.some((r) => cwd.startsWith(r))) cwd = loaded.roots[0] ?? '';
		} catch (error) {
			notice(message(error), 'error');
		}
	}

	/** Take back the agent this page left running (after a reload). */
	async function resume(parked: Parked) {
		if (!conn || phase !== 'idle') return;
		phase = 'starting';
		items = [];
		try {
			await conn.request('_webacp/tools/register', { tools });
			const resumed = await conn.request('_webacp/resume', { run: parked.run });
			sessionId = resumed.run.sessions.at(-1);
			agentName = resumed.initialize?.agentInfo?.title ?? info?.agents.find((a) => a.id === parked.agent)?.name ?? parked.agent;
			modes = null;
			phase = 'ready';
			if (info) info.parked = [];
			notice(`Resumed ${agentName}. What it wrote while you were away follows.`, 'info');
		} catch (error) {
			phase = 'idle';
			notice(message(error), 'error');
		}
	}

	async function start() {
		if (phase !== 'idle' || !conn) return;
		// One connection runs one agent: reconnect for a fresh one.
		if (items.length) {
			await connect();
			while (status !== 'online') {
				if (status === 'closed') return;
				await new Promise((r) => setTimeout(r, 50));
			}
		}
		phase = 'starting';
		items = [];
		try {
			await conn.request('_webacp/tools/register', { tools });
			const init = await conn.request('initialize', {
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: 'webacp-demo', version: '0.1.0' },
				_meta: { webacp: { agent: agentId } }
			});
			const session = await conn.request('session/new', { cwd, mcpServers: [] });
			sessionId = session.sessionId;
			agentName = init.agentInfo?.title ?? info?.agents.find((a) => a.id === agentId)?.name ?? agentId;
			modes = readModes(session);
			phase = 'ready';
			notice(`${agentName} is ready in ${cwd}`, 'info');
		} catch (error) {
			phase = 'idle';
			notice(message(error), 'error');
		}
	}

	function readModes(session: any) {
		if (session.modes)
			return { current: session.modes.currentModeId, available: session.modes.availableModes };
		const option = session.configOptions?.find((o: any) => o.id === 'mode');
		if (option)
			return {
				current: option.currentValue,
				available: option.options.map((o: any) => ({ id: o.value, name: o.name }))
			};
		return null;
	}

	async function setMode(id: string) {
		if (!modes || id === modes.current) return;
		const previous = modes.current;
		modes.current = id;
		try {
			await conn!.request('session/set_mode', { sessionId, modeId: id });
		} catch (error) {
			modes.current = previous;
			notice(message(error), 'error');
		}
	}

	function onUpdate(u: any) {
		switch (u.sessionUpdate) {
			case 'agent_message_chunk':
				return append('agent', u.content?.type === 'text' ? u.content.text : '');
			case 'agent_thought_chunk':
				return append('thought', u.content?.type === 'text' ? u.content.text : '');
			case 'tool_call':
				items.push({ kind: 'tool', id: u.toolCallId, title: u.title ?? 'Tool', status: u.status ?? 'pending', toolKind: u.kind });
				return scroll();
			case 'tool_call_update': {
				const item = items.find((i) => i.kind === 'tool' && i.id === u.toolCallId);
				if (item?.kind === 'tool') {
					if (u.title) item.title = u.title;
					if (u.status) item.status = u.status;
				}
				return;
			}
			case 'current_mode_update':
				if (modes) modes.current = u.currentModeId;
				return;
		}
	}

	function append(kind: 'agent' | 'thought', text: string) {
		if (!text) return;
		const last = items.at(-1);
		if (last?.kind === kind) last.text += text;
		else items.push({ kind, text });
		scroll();
	}

	async function send() {
		const text = draft.trim();
		if (!text || busy || phase !== 'ready') return;
		draft = '';
		items.push({ kind: 'user', text });
		scroll();
		busy = true;
		try {
			const result = await conn!.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
			if (result.stopReason !== 'end_turn') notice(`Stopped: ${result.stopReason}`, 'info');
		} catch (error) {
			notice(message(error), 'error');
		} finally {
			busy = false;
		}
	}

	function cancel() {
		conn?.notify('session/cancel', { sessionId });
		dropPermissions();
	}

	/** ACP: on cancel, every open permission request is answered `cancelled`. */
	function dropPermissions() {
		for (const p of permissions) p.resolve({ outcome: { outcome: 'cancelled' } });
		permissions = [];
	}

	function answer(permission: Permission, optionId: string | null) {
		permission.resolve({
			outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
		});
		permissions = permissions.filter((p) => p !== permission);
	}

	function notice(text: string, tone: 'info' | 'error') {
		items.push({ kind: 'notice', text, tone });
		scroll();
	}

	function message(error: unknown) {
		return error instanceof Error ? error.message : String(error);
	}

	async function scroll() {
		await tick();
		transcript?.scrollTo({ top: transcript.scrollHeight });
	}

	function onKey(event: KeyboardEvent) {
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			send();
		}
	}

	const denied = $derived(info?.agents.find((a) => a.id === agentId)?.deniedModes ?? []);
	const permission = $derived(permissions[0]);
	const statusText: Record<DeviceStatus, string> = {
		connecting: 'Connecting…',
		online: 'Device online',
		offline: 'Device offline',
		closed: 'Not connected'
	};

	init();
</script>

<svelte:head><title>webacp demo</title></svelte:head>

<div class="app">
	<header>
		<a class="brand" href="/">webacp <span>demo</span></a>
		<form class="conn" onsubmit={(e) => (e.preventDefault(), init())}>
			<label>Relay <input bind:value={relay} spellcheck="false" /></label>
			<button type="submit" class="secondary">Use</button>
		</form>
		{#if pairing && device}
			<div class="device">
				<select value={device.id} onchange={(e) => selectDevice(e.currentTarget.value)} aria-label="Device">
					{#each pairing.devices as d (d.id)}
						<option value={d.id}>{deviceLabel(d)}{online[d.id] === false ? ' (offline)' : ''}</option>
					{/each}
				</select>
				<button class="link" onclick={() => ((adding = true), beginPairing())}>Add device</button>
				<button class="link" onclick={forget}>Forget</button>
			</div>
			<div class="badge" class:on={encrypted} title={encrypted ? 'Only this page and your device can read the messages; the relay sees ciphertext.' : device.pub ? 'Not connected yet' : 'Paired before end-to-end encryption: pair this device again to turn it on'}>
				{encrypted ? 'End-to-end encrypted' : 'Not encrypted'}
			</div>
			<div class="status {status}"><i></i>{statusText[status]}</div>
		{:else}
			<div class="status"><i></i>Not paired</div>
		{/if}
	</header>

	<main>
		<section class="chat">
			<div class="transcript" bind:this={transcript}>
				{#if checkNotice}
					<div class="notice info banner">
						{checkNotice} <button class="link" onclick={() => (checkNotice = '')}>Dismiss</button>
					</div>
				{/if}
				{#if !device || adding}
					<div class="pair">
						<h1>{adding ? 'Add another computer' : 'Use the agent on your computer'}</h1>
						<p class="lead">
							Claude Code, Codex or goose on your own machine, used from this page. Your agent asks before it
							acts, and you answer here. Messages are encrypted end to end between this page and your computer.
						</p>
						{#if pairState === 'waiting' && commands}
							<p>Run this on the computer with your agents. It installs webacp and pairs it with this page:</p>
							<div class="cmd">
								<span class="os">macOS / Linux</span><code>{commands.unix}</code>
								<button class="secondary" onclick={() => copy(commands.unix)}>{copied === commands.unix ? 'Copied' : 'Copy'}</button>
							</div>
							<div class="cmd">
								<span class="os">Windows</span><code>{commands.windows}</code>
								<button class="secondary" onclick={() => copy(commands.windows)}>{copied === commands.windows ? 'Copied' : 'Copy'}</button>
							</div>
							<p class="hint">
								Already installed? <code>{commands.installed}</code>
							</p>
							<p class="waiting">Waiting for the device… code <strong>{pairCode}</strong>, valid for 10 minutes.</p>
						{:else}
							{#if pairNote}<p class="notice error">{pairNote}</p>{/if}
							<button onclick={beginPairing} disabled={pairState === 'starting'}>
								{pairState === 'starting' ? 'Preparing…' : 'Connect your agent'}
							</button>
						{/if}
						{#if adding}
							<button class="secondary" onclick={() => ((adding = false), pairRun++, (pairCode = ''), (pairState = 'idle'))}>Cancel</button>
						{/if}
					</div>
				{:else if items.length === 0}
					<div class="empty">
						{#if info?.parked?.length && phase === 'idle'}
							{@const parked = info.parked[0]}
							<p>
								Your session with {info.agents.find((a) => a.id === parked.agent)?.name ?? parked.agent} is still running
								on {info.name} (left {parked.parkedSeconds} s ago).
							</p>
							<button onclick={() => resume(parked)}>Resume it</button>
							<p class="hint">Or start a new one on the right.</p>
						{:else if status === 'offline'}
							<p>Your device is not connected. On the computer with your agents, run:</p>
							<code>webacp up</code>
						{:else}
							<p>Pick an agent and a folder, then start a session.</p>
						{/if}
					</div>
				{/if}
				{#each items as item, i (i)}
					{#if item.kind === 'user'}
						<div class="msg user">{item.text}</div>
					{:else if item.kind === 'agent'}
						<div class="msg agent">{item.text}</div>
					{:else if item.kind === 'thought'}
						<details class="thought"><summary>Thinking</summary>{item.text}</details>
					{:else if item.kind === 'tool'}
						<div class="tool {item.status}">
							<span class="dot"></span><span class="title">{item.title}</span>
							<span class="state">{item.status.replace('_', ' ')}</span>
						</div>
					{:else if item.kind === 'notice'}
						<div class="notice {item.tone}">{item.text}</div>
					{/if}
				{/each}
				{#if busy}<div class="working">{agentName} is working…</div>{/if}
			</div>

			<div class="composer">
				<textarea
					bind:value={draft}
					onkeydown={onKey}
					rows="3"
					placeholder={phase === 'ready' ? `Message ${agentName} (Enter to send, Shift+Enter for a new line)` : 'Start a session first'}
					disabled={phase !== 'ready'}
				></textarea>
				{#if busy}
					<button class="secondary" onclick={cancel}>Stop</button>
				{:else}
					<button onclick={send} disabled={phase !== 'ready' || !draft.trim()}>Send</button>
				{/if}
			</div>
		</section>

		<aside>
			<section>
				<h2>Session</h2>
				<label>
					Agent
					<select bind:value={agentId} disabled={!info || phase === 'starting'}>
						{#each info?.agents ?? [] as agent (agent.id)}
							<option value={agent.id} disabled={!agent.available}>
								{agent.name}{agent.available ? '' : ' (not installed)'}
							</option>
						{/each}
					</select>
				</label>
				<label>
					Folder
					<input bind:value={cwd} list="roots" spellcheck="false" disabled={!info || phase === 'starting'} />
					<datalist id="roots">
						{#each info?.roots ?? [] as root (root)}<option value={root}></option>{/each}
					</datalist>
					<small>Must be inside a folder the device shares.</small>
				</label>
				<button onclick={start} disabled={status !== 'online' || !agentId || !cwd || phase === 'starting'}>
					{phase === 'starting' ? 'Starting…' : phase === 'ready' ? 'New session' : 'Start session'}
				</button>
				{#if modes}
					<label>
						Permission mode
						<select value={modes.current} onchange={(e) => setMode(e.currentTarget.value)}>
							{#each modes.available as mode (mode.id)}
								<option value={mode.id} disabled={denied.includes(mode.id)}>
									{mode.name}{denied.includes(mode.id) ? ' — not allowed by the device' : ''}
								</option>
							{/each}
						</select>
					</label>
				{/if}
			</section>

			<section>
				<h2>Tools this page offers</h2>
				<p class="hint">
					The agent can call <code>get_page_note</code> (reads the note below) and <code>show_toast</code>.
					Try: “Read my page note and show me a one-line summary as a toast.”
				</p>
				<textarea class="note" bind:value={note} rows="4"></textarea>
				{#if toolLog.length}
					<ul class="log">
						{#each toolLog.slice(0, 6) as entry, i (i)}
							<li><span>{entry.at}</span> <code>{entry.name}</code> {entry.args}</li>
						{/each}
					</ul>
				{/if}
			</section>
		</aside>
	</main>
</div>

{#if permission}
	<div class="overlay">
		<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="perm-title">
			<p class="eyebrow">{agentName} asks for permission</p>
			<h3 id="perm-title">{permission.title}</h3>
			<div class="options">
				{#each permission.options as option (option.optionId)}
					<button
						class={option.kind.startsWith('reject') ? 'secondary' : ''}
						onclick={() => answer(permission, option.optionId)}>{option.name}</button
					>
				{/each}
			</div>
			{#if permissions.length > 1}<p class="more">{permissions.length - 1} more waiting</p>{/if}
		</div>
	</div>
{/if}

<div class="toasts">
	{#each toasts as toast (toast.id)}<div class="toast">{toast.text}</div>{/each}
</div>

<style>
	.app {
		height: 100vh;
		display: grid;
		grid-template-rows: auto 1fr;
	}
	header {
		display: flex;
		align-items: center;
		gap: 24px;
		padding: 10px 20px;
		border-bottom: 1px solid var(--line);
		background: var(--panel);
	}
	.brand {
		color: inherit;
		text-decoration: none;
		font-weight: 650;
		letter-spacing: -0.01em;
	}
	.brand span {
		color: var(--muted);
		font-weight: 450;
	}
	.conn {
		display: flex;
		align-items: center;
		gap: 12px;
		flex: 1;
	}
	.conn label {
		display: flex;
		align-items: center;
		gap: 6px;
		color: var(--muted);
		font-size: 13px;
	}
	.conn input {
		width: 240px;
	}
	.device {
		display: flex;
		align-items: center;
		gap: 10px;
		font-size: 13px;
		color: var(--muted);
	}
	.device select {
		padding: 4px 8px;
		font-size: 13px;
	}
	.badge {
		font-size: 12px;
		padding: 3px 8px;
		border-radius: 999px;
		border: 1px solid var(--line);
		color: var(--muted);
		white-space: nowrap;
	}
	.badge.on {
		border-color: var(--ok);
		color: var(--ok);
	}
	.banner {
		margin-bottom: 8px;
	}
	button.link {
		background: none;
		border: none;
		color: var(--accent);
		padding: 0;
		font-weight: 500;
	}
	.pair {
		margin: auto;
		max-width: 620px;
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.pair h1 {
		margin: 0;
		font-size: 22px;
		letter-spacing: -0.01em;
	}
	.pair p {
		margin: 0;
		line-height: 1.5;
	}
	.pair .lead {
		color: var(--muted);
	}
	.pair > button {
		align-self: flex-start;
	}
	.cmd {
		display: grid;
		grid-template-columns: 110px 1fr auto;
		align-items: center;
		gap: 10px;
		padding: 8px 8px 8px 12px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--panel);
	}
	.cmd .os {
		font-size: 12px;
		color: var(--muted);
	}
	.cmd code {
		word-break: break-all;
		line-height: 1.5;
	}
	.waiting {
		color: var(--muted);
		font-size: 13px;
	}
	.status {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13px;
		color: var(--muted);
		white-space: nowrap;
	}
	.status i {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--faint);
	}
	.status.online i {
		background: var(--ok);
	}
	.status.offline i {
		background: var(--warn);
	}
	.status.connecting i {
		background: var(--accent);
	}

	main {
		display: grid;
		grid-template-columns: 1fr 320px;
		min-height: 0;
	}
	.chat {
		display: grid;
		grid-template-rows: 1fr auto;
		min-height: 0;
	}
	.transcript {
		overflow-y: auto;
		padding: 24px max(24px, calc((100% - 760px) / 2));
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.empty {
		margin: auto;
		text-align: center;
		color: var(--muted);
	}
	.empty code {
		display: inline-block;
		margin-top: 4px;
		padding: 8px 12px;
		background: var(--panel);
		border: 1px solid var(--line);
		border-radius: 6px;
		color: var(--text);
	}
	.msg {
		white-space: pre-wrap;
		line-height: 1.55;
		overflow-wrap: anywhere;
	}
	.msg.user {
		align-self: flex-end;
		max-width: 80%;
		background: var(--accent-soft);
		padding: 8px 12px;
		border-radius: 12px 12px 2px 12px;
	}
	.thought {
		color: var(--muted);
		font-size: 13px;
		white-space: pre-wrap;
	}
	.thought summary {
		cursor: pointer;
	}
	.tool {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 13px;
		padding: 6px 10px;
		border: 1px solid var(--line);
		border-radius: 6px;
		background: var(--panel);
	}
	.tool .title {
		flex: 1;
		font-family: var(--mono);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.tool .state {
		color: var(--muted);
	}
	.tool .dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--faint);
	}
	.tool.in_progress .dot {
		background: var(--accent);
	}
	.tool.completed .dot {
		background: var(--ok);
	}
	.tool.failed .dot {
		background: var(--bad);
	}
	.notice {
		font-size: 13px;
		white-space: pre-wrap;
		color: var(--muted);
		border-left: 2px solid var(--line);
		padding-left: 10px;
	}
	.notice.error {
		color: var(--bad);
		border-color: var(--bad);
	}
	.working {
		color: var(--muted);
		font-size: 13px;
	}
	.composer {
		display: flex;
		gap: 10px;
		align-items: flex-end;
		padding: 12px max(24px, calc((100% - 760px) / 2)) 20px;
	}
	.composer textarea {
		flex: 1;
		resize: none;
	}

	aside {
		border-left: 1px solid var(--line);
		background: var(--panel);
		overflow-y: auto;
		padding: 20px;
		display: flex;
		flex-direction: column;
		gap: 28px;
	}
	aside section {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	h2 {
		margin: 0;
		font-size: 12px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--muted);
	}
	aside label {
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-size: 13px;
	}
	small,
	.hint {
		color: var(--muted);
		font-size: 12px;
		margin: 0;
		line-height: 1.5;
	}
	.note {
		font-size: 13px;
	}
	.log {
		list-style: none;
		margin: 0;
		padding: 0;
		font-size: 12px;
		display: flex;
		flex-direction: column;
		gap: 4px;
		color: var(--muted);
		overflow-wrap: anywhere;
	}

	.overlay {
		position: fixed;
		inset: 0;
		background: rgb(15 18 25 / 0.35);
		display: grid;
		place-items: center;
	}
	.dialog {
		width: min(460px, calc(100vw - 32px));
		background: var(--bg);
		border-radius: 10px;
		padding: 20px 22px;
		box-shadow: 0 20px 50px rgb(0 0 0 / 0.2);
	}
	.eyebrow {
		margin: 0;
		font-size: 12px;
		color: var(--muted);
	}
	.dialog h3 {
		margin: 6px 0 18px;
		font-size: 16px;
		font-family: var(--mono);
		font-weight: 500;
		overflow-wrap: anywhere;
	}
	.options {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.more {
		margin: 12px 0 0;
		font-size: 12px;
		color: var(--muted);
	}
	.toasts {
		position: fixed;
		top: 64px;
		right: 340px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.toast {
		background: var(--text);
		color: var(--bg);
		padding: 10px 14px;
		border-radius: 8px;
		font-size: 14px;
		max-width: 360px;
		box-shadow: 0 8px 24px rgb(0 0 0 / 0.18);
	}
</style>
