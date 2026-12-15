// `bun run program <command>` (or `bun headless/cli.ts …`; Node 22.7+: `node --experimental-transform-types
// headless/cli.ts …`): a command line over headless/client.ts for a WebACP program key.
//
// The key comes from WEBACP_KEY or --key-file <path>, never from an argument (it would land in the
// shell's history); on Unix a key file others can read is refused. Text from the computer is
// printed with control characters and escape sequences made visible, so an agent's answer cannot
// drive the terminal. `--json` prints one JSON object per line instead. Exit codes: see EXIT.
import { readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { SecretError, readSecret } from '../src/program-secret.ts';
import { type PermissionRequest, ProgramClient, ProgramError, type ProgramErrorCode, type ProgramSession, type PromptTurn, type Turn } from './client.ts';

/** What scripts can tell apart. */
export const EXIT = {
	ok: 0,
	failed: 1,
	usage: 2,
	/** The key is missing, malformed, or in a file others can read. */
	key: 3,
	expired: 4,
	/** Revoked, or unknown to the relay or the computer. */
	revoked: 5,
	/** The computer is offline or the relay cannot be reached. */
	offline: 6,
	/** WebACP needs a membership for this computer. */
	upgrade: 7,
	/** The computer refused the request. */
	refused: 8,
	/** This machine's clock is off. */
	clock: 9,
	interrupted: 130,
} as const;

const CODE_EXIT: Record<ProgramErrorCode, number> = { key: EXIT.key, expired: EXIT.expired, revoked: EXIT.revoked, offline: EXIT.offline, upgrade: EXIT.upgrade, clock: EXIT.clock, refused: EXIT.refused, failed: EXIT.failed };

/** ACP tool kinds a permission request names (`--allow` takes these). */
export const KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other'] as const;

const USAGE = `Usage: bun run program [options] <command> [arguments]

The key: WEBACP_KEY=<key> in the environment, or --key-file <path> (chmod 600). Never as an argument.

Commands:
  whoami                      what the key is: computer, app, name, expiry (no connection)
  info                        the computer: name, version, the app's folder, agents
  agents                      the agents on the computer
  list                        the app's conversations
  show <id>                   one conversation (GenUI blocks as [block: title])
  new [--agent <id>] [--cwd <dir>] <prompt…>   a new conversation ("-": the prompt from stdin)
  send <id> <prompt…>         continue a conversation
  chat [<id>]                 talk, line by line (empty line: nothing; /cancel; /quit)
  files [<path>]              what is in the app's folder
  read <path>                 print a file (in the app's folder, or an absolute path)
  write <path>                write stdin to a text file in the app's folder
  revoke                      revoke this key on the computer (it cannot connect again)

Options:
  --json                      one JSON object per line (for scripts)
  --allow <kind>[,<kind>…]    allow these permission requests without asking (${KINDS.join(', ')});
                              otherwise asked on a terminal, denied when not on one
  --key-file <path>           read the key from this file

Exit codes: 0 done, 1 failed, 2 usage, 3 bad key, 4 expired, 5 revoked, 6 offline, 7 WebACP membership
needed, 8 refused by the computer, 9 clock off, 130 interrupted.`;

export interface CliIO {
	env: Record<string, string | undefined>;
	argv: string[];
	stdout: { write(chunk: string | Uint8Array): unknown; isTTY?: boolean };
	stderr: { write(chunk: string): unknown; isTTY?: boolean };
	stdin: { isTTY?: boolean; lines(): AsyncIterator<string>; text(): Promise<string> };
	platform: string;
	/** The key file's text and its Unix mode bits. */
	readKeyFile(path: string): { text: string; mode: number };
	/** Ctrl-C: returns the unsubscribe. */
	onInterrupt(fn: () => void): () => void;
	/** For tests: options for the client (sockets, waits). */
	client?: Partial<Parameters<typeof ProgramClient.connect>[0]>;
}

/** Control characters and escape sequences made visible: ESC and C0 as control pictures, C1 and
 * bidirectional overrides as U+FFFD; newlines and tabs stay. */
export function neutralise(text: string): string {
	return text
		.replace(/\r\n/g, '\n')
		.replace(/[\u0000-\u0008\u000b-\u001f]/g, (c) => String.fromCharCode(0x2400 + c.charCodeAt(0)))
		.replace(/\u007f/g, '␡')
		.replace(/[\u0080-\u009f‎‏‪-‮⁦-⁩]/g, '�');
}

interface Args {
	command: string;
	rest: string[];
	json: boolean;
	allow: Set<string>;
	keyFile?: string;
	agent?: string;
	cwd?: string;
	help: boolean;
}

class UsageError extends Error {}

export function parseArgs(argv: string[]): Args {
	const out: Args = { command: '', rest: [], json: false, allow: new Set(), help: false };
	const value = (i: number, flag: string) => {
		const v = argv[i + 1];
		if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
		return v;
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (/^wacp_sk_/.test(a.trim()) || a.includes('wacp_sk_1_')) throw new UsageError('Never give the key as an argument (it stays in your shell history): use WEBACP_KEY or --key-file <path>');
		if (a === '--json') out.json = true;
		else if (a === '--help' || a === '-h') out.help = true;
		else if (a === '--key-file') out.keyFile = value(i++, a);
		else if (a === '--agent') out.agent = value(i++, a);
		else if (a === '--cwd') out.cwd = value(i++, a);
		else if (a === '--allow') {
			for (const k of value(i++, a).split(',').map((x) => x.trim()).filter(Boolean)) {
				if (!(KINDS as readonly string[]).includes(k)) throw new UsageError(`--allow: ${k} is not a kind (${KINDS.join(', ')})`);
				out.allow.add(k);
			}
		} else if (a === '--') {
			out.rest.push(...argv.slice(i + 1));
			break;
		} else if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}`);
		else if (!out.command) out.command = a;
		else out.rest.push(a);
	}
	return out;
}

/** The key: WEBACP_KEY, or a key file only its owner can read (on Unix). */
function keyText(io: CliIO, args: Args): string {
	if (args.keyFile) {
		let file: { text: string; mode: number };
		try {
			file = io.readKeyFile(args.keyFile);
		} catch {
			throw new ProgramError('key', `Cannot read the key file ${args.keyFile}`);
		}
		if (io.platform !== 'win32' && (file.mode & 0o077) !== 0) {
			throw new ProgramError('key', `${args.keyFile} can be read by other users (mode ${(file.mode & 0o777).toString(8).padStart(3, '0')}): run chmod 600 ${args.keyFile}`);
		}
		return file.text;
	}
	const env = io.env.WEBACP_KEY;
	if (env) return env;
	throw new UsageError('No key: set WEBACP_KEY, or give --key-file <path>');
}

export async function main(io: CliIO): Promise<number> {
	const out = (s: string) => io.stdout.write(s);
	const err = (s: string) => io.stderr.write(s);
	let args: Args;
	try {
		args = parseArgs(io.argv);
	} catch (e) {
		err(`${(e as Error).message}\n\n${USAGE}\n`);
		return EXIT.usage;
	}
	if (args.help || !args.command) {
		(args.help ? out : err)(`${USAGE}\n`);
		return args.help ? EXIT.ok : EXIT.usage;
	}
	const json = (o: unknown) => out(`${JSON.stringify(o)}\n`);
	const fail = (e: unknown): number => {
		const pe = e instanceof ProgramError ? e : e instanceof UsageError ? null : new ProgramError('failed', e instanceof Error ? e.message : String(e));
		if (!pe) {
			err(`${(e as Error).message}\n`);
			return EXIT.usage;
		}
		if (args.json) json({ type: 'error', code: pe.code, message: pe.message, ...(pe.link ? { link: pe.link } : {}) });
		else err(`${neutralise(pe.message)}${pe.link ? `\n${pe.link}` : ''}\n`);
		return CODE_EXIT[pe.code] ?? EXIT.failed;
	};
	let client: ProgramClient | null = null;
	const lines = lineReader(io);
	const interactive = !args.json && !!io.stdin.isTTY && !!io.stderr.isTTY;
	try {
		const text = keyText(io, args);
		if (args.command === 'whoami') {
			let s;
			try {
				s = await readSecret(text, { allowExpired: true });
			} catch (e) {
				throw e instanceof SecretError ? new ProgramError('key', `The program key: ${e.message}`) : e;
			}
			const expired = s.expires <= Date.now();
			const facts = { computer: s.device, relay: s.relay, app: s.origin, name: s.name, key: s.key, expires: s.expires, expired };
			if (args.json) json({ type: 'key', ...facts });
			else out(`${neutralise(`Key “${s.name}” for ${s.origin}\nComputer ${s.device} via ${s.relay}\nPublic key ${s.key}\n${expired ? 'Expired' : 'Expires'} ${new Date(s.expires).toISOString()}`)}\n`);
			return expired ? EXIT.expired : EXIT.ok;
		}
		const known = ['info', 'agents', 'list', 'show', 'new', 'send', 'chat', 'files', 'read', 'write', 'revoke'];
		if (!known.includes(args.command)) throw new UsageError(`Unknown command ${args.command}\n\n${USAGE}`);
		const need = (n: number, what: string) => {
			if (args.rest.length < n) throw new UsageError(`${args.command} needs ${what}`);
		};
		if (args.command === 'show' || args.command === 'read' || args.command === 'write') need(1, args.command === 'show' ? 'a conversation id' : 'a path');
		if (args.command === 'send') need(2, 'a conversation id and a prompt');
		if (args.command === 'new') need(1, 'a prompt');

		const onPermission = async (r: PermissionRequest) => {
			if (args.allow.has(r.kind)) return 'allow' as const;
			if (!interactive) return 'deny' as const;
			err(`\n${neutralise(`The agent asks to ${r.kind}: ${r.title}`)}\nAllow once? [y/N] `);
			const answer = await lines.next();
			return /^y(es)?$/i.test((answer ?? '').trim()) ? ('allow' as const) : ('deny' as const);
		};
		client = await ProgramClient.connect({ key: text, onPermission, ...io.client });
		client.on((e) => {
			if (e.type === 'permission') {
				if (args.json) json({ type: 'permission', title: e.request.title, kind: e.request.kind, decision: e.decision });
				else if (e.decision === 'deny' && !interactive) err(`\n${neutralise(`Denied (${e.request.kind}): ${e.request.title}`)} — use --allow ${e.request.kind} to allow it\n`);
			} else if (e.type === 'status' && e.state === 'reconnecting' && !args.json) err('\n(reconnecting…)\n');
		});
		const c = client;
		switch (args.command) {
			case 'info': {
				const info = await c.info();
				if (args.json) json({ type: 'info', ...info });
				else {
					const agents = (Array.isArray(info.agents) ? info.agents : []).map((a: any) => `${a.id}${a.available ? '' : ' (not installed)'}`).join(', ');
					out(`${neutralise(`${String(info.name ?? '')} · WebACP ${String(info.version ?? '?')}\nApp folder: ${String(info.workspace ?? '(none yet)')}\nAgents: ${agents}${info.program ? `\nAs ${String(info.program.origin)} (key “${String(info.program.name)}”, until ${new Date(Number(info.program.expires)).toISOString()})` : ''}`)}\n`);
				}
				return EXIT.ok;
			}
			case 'agents': {
				for (const a of await c.agents()) args.json ? json({ type: 'agent', ...a }) : out(`${neutralise(`${a.id}\t${a.name}${a.available ? '' : '\t(not installed)'}`)}\n`);
				return EXIT.ok;
			}
			case 'list': {
				for (const x of await c.conversations()) args.json ? json({ type: 'conversation', ...x }) : out(`${neutralise(`${x.id}\t${new Date(x.updated).toISOString().slice(0, 16).replace('T', ' ')}\t${x.agent}\t${x.title}`)}\n`);
				return EXIT.ok;
			}
			case 'show': {
				const turns = await c.read(args.rest[0]!);
				for (const t of turns) args.json ? json({ type: 'turn', ...t }) : out(showTurn(t));
				return EXIT.ok;
			}
			case 'files': {
				const r = await c.files(args.rest[0]);
				for (const e of r.entries) args.json ? json({ type: 'file', ...e }) : out(`${neutralise(`${e.folder ? `${e.name}/` : e.name}\t${e.folder ? '' : e.size}`)}\n`);
				if (r.truncated && !args.json) err('(more not shown)\n');
				return EXIT.ok;
			}
			case 'read': {
				const f = await c.readFile(args.rest[0]!);
				if (args.json) json({ type: 'file', path: f.path, name: f.name, mime: f.mime, size: f.size, ...(f.text !== undefined ? { text: f.text } : { base64: f.bytes ? Buffer.from(f.bytes).toString('base64') : '' }) });
				else if (f.text !== undefined) out(io.stdout.isTTY ? neutralise(f.text) : f.text);
				else if (io.stdout.isTTY) err(`${neutralise(f.name)} is ${f.mime}, ${f.size} bytes: redirect it to a file (> ${neutralise(f.name)})\n`);
				else io.stdout.write(f.bytes ?? new Uint8Array());
				return EXIT.ok;
			}
			case 'write': {
				const content = await io.stdin.text();
				const r = await c.writeFile(args.rest[0]!, content);
				args.json ? json({ type: 'written', ...r }) : err(`${neutralise(`Wrote ${r.path} (${r.bytes} bytes)`)}\n`);
				return EXIT.ok;
			}
			case 'revoke': {
				await c.revokeSelf().catch((e) => {
					// The computer closes this channel as it answers: a close after the request went out is the answer.
					if (!(e instanceof ProgramError && (e.code === 'revoked' || e.code === 'offline'))) throw e;
				});
				args.json ? json({ type: 'revoked' }) : err('This key is revoked: it cannot connect again.\n');
				return EXIT.ok;
			}
			case 'new':
			case 'send': {
				const prompt = args.command === 'new' ? args.rest.join(' ') : args.rest.slice(1).join(' ');
				const body = prompt === '-' ? await io.stdin.text() : prompt;
				const session = await c.start({ ...(args.command === 'send' ? { conversation: args.rest[0] } : {}), ...(args.agent ? { agent: args.agent } : {}), ...(args.cwd ? { cwd: args.cwd } : {}) });
				if (args.json) json({ type: 'session', id: session.id, agent: session.agent, cwd: session.cwd });
				else if (args.command === 'new') err(`conversation ${session.id}\n`);
				return await runTurn(session.prompt(body), session, io, args.json);
			}
			case 'chat': {
				const session = await c.start({ ...(args.rest[0] ? { conversation: args.rest[0] } : {}), ...(args.agent ? { agent: args.agent } : {}), ...(args.cwd ? { cwd: args.cwd } : {}) });
				if (args.json) json({ type: 'session', id: session.id, agent: session.agent, cwd: session.cwd });
				else err(`${neutralise(`conversation ${session.id} with ${session.agent} — /quit to leave, /cancel (or Ctrl-C) to stop an answer`)}\n`);
				for (;;) {
					if (!args.json && io.stderr.isTTY) err('> ');
					const line = await lines.next();
					if (line === null || line.trim() === '/quit') return EXIT.ok;
					if (!line.trim() || line.trim() === '/cancel') continue;
					const code = await runTurn(session.prompt(line), session, io, args.json);
					if (code !== EXIT.ok && code !== EXIT.interrupted) return code;
				}
			}
		}
		return EXIT.ok;
	} catch (e) {
		return fail(e);
	} finally {
		lines.close();
		client?.close();
	}
}

/** Streams a turn: the agent's text to stdout, the tools it uses to stderr (or JSON lines). Ctrl-C cancels it. */
async function runTurn(turn: PromptTurn, session: ProgramSession, io: CliIO, asJson: boolean): Promise<number> {
	let cancelled = false;
	const off = io.onInterrupt(() => {
		cancelled = true;
		session.cancel();
	});
	let wrote = false;
	let endedLine = true;
	try {
		for await (const u of turn) {
			if (asJson) {
				io.stdout.write(`${JSON.stringify({ type: 'update', session: session.id, update: u })}\n`);
				continue;
			}
			if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
				const t = neutralise(String(u.content.text ?? ''));
				io.stdout.write(t);
				wrote = true;
				endedLine = t.endsWith('\n');
			} else if (u.sessionUpdate === 'tool_call' && typeof u.title === 'string') {
				io.stderr.write(`${endedLine ? '' : '\n'}· ${neutralise(u.title)}\n`);
				endedLine = true;
			}
		}
		const stop = await turn.done;
		if (asJson) io.stdout.write(`${JSON.stringify({ type: 'end', session: session.id, stopReason: stop })}\n`);
		else {
			if (wrote && !endedLine) io.stdout.write('\n');
			if (stop !== 'end_turn') io.stderr.write(`(stopped: ${neutralise(stop)})\n`);
		}
		return cancelled || stop === 'cancelled' ? EXIT.interrupted : EXIT.ok;
	} catch (e) {
		if (!asJson && wrote && !endedLine) io.stdout.write('\n');
		throw e;
	} finally {
		off();
	}
}

function showTurn(t: Turn): string {
	if (t.role === 'person') {
		if ('action' in t) return `${neutralise(`you: [used ${t.action.label ?? t.action.name}${t.action.block ? ` in ${t.action.block}` : ''}]`)}\n\n`;
		return `${neutralise(`you: ${t.text}${t.attachments.length ? ` [attached: ${t.attachments.join(', ')}]` : ''}`)}\n\n`;
	}
	const parts: string[] = [];
	for (const i of t.items) {
		if (i.kind === 'text') parts.push(i.text);
		else if (i.kind === 'tool') parts.push(`  · ${i.title} (${i.status})`);
		else if (i.kind === 'block') parts.push(`[block: ${i.title}]`);
		else if (i.kind === 'question') parts.push(`[question: ${i.title || i.fields.join(' / ')}]${i.answer ? ` → ${JSON.stringify(i.answer)}` : ''}`);
		else if (i.kind === 'notice') parts.push(`(${i.text})`);
		else if (i.kind === 'image') parts.push(`[image: ${i.mime}]`);
		else if (i.kind === 'plan') parts.push(i.entries.map((e) => `  [${e.status === 'completed' ? 'x' : ' '}] ${e.content}`).join('\n'));
	}
	return parts.length ? `${neutralise(`agent: ${parts.join('\n')}`)}\n\n` : '';
}

/** Lines of stdin, shared by `chat` and the permission questions. */
function lineReader(io: CliIO) {
	let it: AsyncIterator<string> | null = null;
	return {
		async next(): Promise<string | null> {
			it ??= io.stdin.lines();
			const r = await it.next();
			return r.done ? null : r.value;
		},
		close() {
			void it?.return?.();
		},
	};
}

/** The process's own streams. */
export function processIO(): CliIO {
	let rl: ReturnType<typeof createInterface> | null = null;
	return {
		env: process.env,
		argv: process.argv.slice(2),
		stdout: process.stdout,
		stderr: process.stderr,
		stdin: {
			isTTY: !!process.stdin.isTTY,
			lines() {
				rl ??= createInterface({ input: process.stdin, terminal: false });
				return rl[Symbol.asyncIterator]();
			},
			async text() {
				const chunks: Buffer[] = [];
				for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
				return Buffer.concat(chunks).toString('utf8');
			},
		},
		platform: process.platform,
		readKeyFile(path) {
			return { text: readFileSync(path, 'utf8'), mode: statSync(path).mode };
		},
		onInterrupt(fn) {
			let count = 0;
			const handler = () => {
				if (++count > 1) process.exit(EXIT.interrupted);
				fn();
			};
			process.on('SIGINT', handler);
			return () => void process.off('SIGINT', handler);
		},
	};
}

const isMain = (import.meta as { main?: boolean }).main ?? (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) {
	// Ctrl-C: during an answer the first one cancels it, the second leaves (processIO); otherwise it leaves at once (no listener).
	main(processIO()).then(
		(code) => process.exit(code),
		(e) => {
			process.stderr.write(`${neutralise(e instanceof Error ? e.message : String(e))}\n`);
			process.exit(EXIT.failed);
		},
	);
}
