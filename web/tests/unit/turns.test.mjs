import test from 'node:test';
import assert from 'node:assert/strict';
import { Turns } from '../../src/lib/demo/chat/turns.ts';
import { PageTools } from '../../src/lib/demo/chat/page-tools.svelte.ts';
import {
	attachmentBadgeLabel,
	attachmentPreviewKind,
	formatUploadedAttachmentPrompt,
	isExtractableDocument,
	isLongPaste,
	isText,
	lineCount,
	officeDocumentKind,
	pastedText,
	readAttachment,
	safeBlobMime,
	shrinkImage
} from '../../src/lib/demo/files/files.ts';

test('paste and files share draft ids, count trailing lines and keep the text attachment limit', async () => {
	const pasted = pastedText('  你好  \n\n');
	const file = await readAttachment(new File(['a'.repeat(200_001)], 'script.ts'));
	assert.equal(pasted.name, '你好');
	assert.equal(pasted.size, 12);
	assert.equal(lineCount(pasted.text), 3);
	assert.equal(isLongPaste('a'.repeat(1481) + '\n'.repeat(19)), false);
	assert.equal(isLongPaste('a'.repeat(1501)), true);
	assert.equal(isLongPaste('\n'.repeat(20)), true);
	assert.equal(file.id, pasted.id + 1);
	assert.ok(file.text.endsWith('\n[cut to 200000 of 200001 characters]'));
});

test('web JPEG sizing uses the displayed width and height, or the video resolution', async (t) => {
	const canvas = { getContext: () => ({ drawImage() {} }), toDataURL: (...args) => [canvas.width, canvas.height, ...args] };
	globalThis.document = { createElement: () => canvas };
	t.after(() => { delete globalThis.document; });
	const image = { width: 100, height: 50, naturalWidth: 400, naturalHeight: 200 };
	assert.deepEqual(await shrinkImage(image), [100, 50, 'image/jpeg', 0.86]);
	assert.deepEqual(await shrinkImage({ ...image, videoWidth: 4000, videoHeight: 1000 }), [2000, 500, 'image/jpeg', 0.86]);
});

test('replay reads a linear number of transcript rows even when completions are delayed', () => {
	let reads = 0;
	const items = new Proxy([], {
		get(target, key, receiver) {
			if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		}
	});
	const turns = new Turns({ items, replay: 'show' });
	const n = 200;
	for (let i = 0; i < n; i++) turns.onUpdate({ sessionUpdate: 'tool_call', toolCallId: String(i) });
	for (let i = 0; i < n; i++) turns.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: String(i), title: 'result ' + i });
	assert.ok(reads <= 8 * n, 'transcript reads = ' + reads);
	assert.equal(items.length, n);
	items.forEach((item, i) => assert.equal(item.title, 'result ' + i));
});

test('placed figures read a transcript once and keep the first match across append and restore', () => {
	let visits = 0;
	const items = Array.from({ length: 200 }, (_, i) => ({
		get kind() { visits++; return ['graph', 'widget', 'chart'][i % 3]; }, figure: 'fig-' + (i + 1)
	}));
	const chat = { items };
	chat.turns = new Turns(chat);
	const tools = new PageTools(chat);
	for (const item of items) assert.equal(tools.figure(item.figure), item);
	assert.ok(visits <= 6 * items.length, 'kind reads = ' + visits);
	const duplicate = { kind: 'widget', figure: 'fig-1' };
	items.push(duplicate, { kind: 'chart', figure: 'fig-201' });
	assert.equal(tools.figure('fig-1'), items[0]);
	assert.equal(tools.figure('fig-201'), items.at(-1));
	chat.items = [duplicate];
	assert.equal(tools.figure('fig-1'), duplicate);
	assert.equal(tools.figure('fig-201'), undefined);
});

test('tool and thought lookups follow the last occurrence across append, restore and reset', () => {
	const tool = () => ({ kind: 'tool', callId: 'same' });
	const chat = { items: [tool(), { kind: 'thought' }, tool()] };
	const turns = new Turns(chat);
	const old = chat.items;
	assert.equal(turns.tool('same'), old[2]);
	old.push(tool());
	turns.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'same', title: 'latest' });
	assert.equal(old.length, 4);
	assert.equal(old[3].title, 'latest');
	assert.equal(old[2].title, undefined);
	const end = old[1].ended;
	assert.ok(end);
	chat.items = [tool(), { kind: 'thought' }];
	turns.closeThought();
	assert.ok(chat.items[1].ended);
	assert.equal(turns.tool('same'), chat.items[0]);
	chat.items.length = 0;
	assert.equal(turns.tool('same'), undefined);
	chat.items = old;
	turns.closeThought();
	assert.equal(old[1].ended, end);
	assert.equal(turns.tool('same'), old[3]);
});

test('a plan only replaces an adjacent plan and hidden replay leaves it intact', () => {
	const chat = { items: [] };
	const turns = new Turns(chat);
	const plan = (value) => turns.onUpdate({ sessionUpdate: 'plan', entries: [value] });
	plan('a');
	plan('b');
	chat.items.push({ kind: 'user' });
	plan('c');
	chat.replay = 'hide';
	plan('d');
	assert.deepEqual(chat.items.map((i) => i.entries), [['b'], undefined, ['c']]);
});

test('PDF and binary attachments retain bytes, use safe preview MIME types, upload to disk, and fall back cleanly', async () => {
	const pdfFile = new File(['%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'], 'AI 应用开发-谢钦-2026.6.pdf', { type: '' });
	const att = await readAttachment(pdfFile);
	assert.equal(att.kind, 'other');
	assert.equal(att.mime, 'application/pdf');
	assert.ok(att.base64 && att.base64.length > 0);
	assert.equal(attachmentPreviewKind(att.mime, att.name), 'pdf');
	assert.equal(safeBlobMime('text/html', 'evil.html'), 'application/octet-stream');
	assert.equal(safeBlobMime('image/svg+xml', 'evil.svg'), 'application/octet-stream');
	assert.equal(safeBlobMime('application/pdf', att.name), 'application/pdf');

	const requests = [];
	const makeChat = (handler) => ({
		items: [],
		queued: [],
		status: 'online',
		phase: 'ready',
		sessionId: 's1',
		agentId: 'antigravity',
		agentName: 'Antigravity',
		cwd: '/app',
		prompts: [],
		promptCaps: { image: true, embeddedContext: true },
		speech: { beginTurn() {}, speakStream() {}, hear: async () => null, deviceVoice: () => false },
		conversations: { remember() {} },
		lifecycle: { exclusive: async (fn) => await fn(), startSession: async () => {} },
		permissions: { drop() {} },
		config: { hasPending: false },
		keeping: { scheduleSave() {} },
		notice() {},
		conn: { request: handler }
	});

	// 1. Supported device: _webacp/file/upload saves the PDF to disk and sends its path to the agent
	const chat = makeChat(async (method, params) => {
		requests.push({ method, params });
		if (method === '_webacp/file/upload') {
			return { path: `/Users/dev/files/uploads/1-${params.name}`, name: params.name, mime: params.mime, size: 29 };
		}
		if (method === 'session/prompt') return { stopReason: 'end_turn' };
		return {};
	});
	const turns = new Turns(chat);
	await turns.send('参考这个pdf', [att]);
	assert.deepEqual(requests.map((r) => r.method), ['_webacp/file/upload', 'session/prompt']);
	assert.equal(requests[1].params.prompt[0].text, '参考这个pdf');
	assert.equal(
		requests[1].params.prompt[1].text,
		'[Attached file AI 应用开发-谢钦-2026.6.pdf (application/pdf, 29 bytes), saved on this computer at /Users/dev/files/uploads/1-AI 应用开发-谢钦-2026.6.pdf]'
	);
	assert.equal(chat.items[0].attachments[0].path, '/Users/dev/files/uploads/1-AI 应用开发-谢钦-2026.6.pdf');
	assert.equal(chat.items[0].attachments[0].mime, 'application/pdf');
	assert.equal(chat.items[0].attachments[0].data, att.base64);

	// 2. Older daemon returning -32601 without workspace/write falls back to ACP resource.blob when supported
	const fallbackRequests = [];
	const fallbackChat = makeChat(async (method, params) => {
		fallbackRequests.push({ method, params });
		if (method === '_webacp/file/upload') throw Object.assign(new Error('Unknown webacp method _webacp/file/upload'), { code: -32601 });
		if (method === '_webacp/workspace/write') throw Object.assign(new Error('Unknown webacp method'), { code: -32601 });
		if (method === 'session/prompt') return { stopReason: 'end_turn' };
		return {};
	});
	const fallbackTurns = new Turns(fallbackChat);
	await fallbackTurns.send('参考这个pdf', [att]);
	const sentPrompt = fallbackRequests.find((r) => r.method === 'session/prompt').params.prompt;
	assert.equal(sentPrompt[1].type, 'resource');
	assert.equal(sentPrompt[1].resource.mimeType, 'application/pdf');
	assert.equal(sentPrompt[1].resource.blob, att.base64);
});

test('Office/PDF badges, kinds, and pre-extracted upload prompt enrichment work consistently', async () => {
	assert.equal(officeDocumentKind('', 'report.docx'), 'word');
	assert.equal(officeDocumentKind('application/msword', 'legacy.doc'), 'word');
	assert.equal(officeDocumentKind('', 'metrics.xlsx'), 'sheet');
	assert.equal(officeDocumentKind('', 'ledger.ods'), 'sheet');
	assert.equal(officeDocumentKind('', 'deck.pptx'), 'slides');
	assert.equal(officeDocumentKind('', 'notes.pdf'), null);
	assert.equal(isExtractableDocument('', 'deck.pptx'), true);
	assert.equal(isExtractableDocument('', 'notes.pdf'), true);
	assert.equal(isExtractableDocument('application/zip', 'bundle.zip'), false);
	assert.equal(attachmentBadgeLabel('', 'notes.pdf'), 'PDF');
	assert.equal(attachmentBadgeLabel('', 'report.docx'), 'DOC');
	assert.equal(attachmentBadgeLabel('', 'metrics.xlsx'), 'XLS');
	assert.equal(attachmentBadgeLabel('', 'deck.pptx'), 'PPT');
	assert.equal(isText({ type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name: 'metrics.xlsx' }), false);
	assert.equal(isText({ type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: 'spec.docx' }), false);
	assert.equal(isText({ type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', name: 'deck.pptx' }), false);
	assert.equal(isText({ type: 'application/xml', name: 'feed.xml' }), true);
	const ooxmlAtt = await readAttachment(
		new File([new Uint8Array([80, 75, 3, 4])], 'metrics.xlsx', {
			type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
		})
	);
	assert.equal(ooxmlAtt.kind, 'other');

	const inlinePrompt = formatUploadedAttachmentPrompt(
		'brief.docx',
		'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		1024,
		'/tmp/brief.docx',
		{ format: 'docx', markdown: '# Hello\n\nReady' }
	);
	assert.match(inlinePrompt, /<extracted-document name="brief\.docx" format="docx">/);
	assert.match(inlinePrompt, /# Hello/);

	const bigPrompt = formatUploadedAttachmentPrompt(
		'finance.xlsx',
		'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
		99000,
		'/tmp/finance.xlsx',
		{
			format: 'xlsx',
			pageCount: 2,
			truncated: true,
			mdPath: '/tmp/finance.xlsx.md',
			sheets: [{ name: 'Revenue', totalRows: 500, totalCols: 8 }],
			preview: '| Quarter | Amount |\n| Q1 | 1200 |'
		}
	);
	assert.match(bigPrompt, /Revenue \(500x8\)/);
	assert.match(bigPrompt, /extracted_md=\/tmp\/finance\.xlsx\.md/);
	assert.match(bigPrompt, /<extracted-preview name="finance\.xlsx">/);

	const scannedPrompt = formatUploadedAttachmentPrompt('scan.pdf', 'application/pdf', 4096, '/tmp/scan.pdf', {
		format: 'pdf',
		emptyTextLayer: true,
		hint: 'Scanned PDF without text layer'
	});
	assert.match(scannedPrompt, /Scanned PDF without text layer/);

	const reqs = [];
	const chat = {
		items: [],
		queued: [],
		status: 'online',
		phase: 'ready',
		sessionId: 'sess-1',
		agentId: 'claude',
		agentName: 'Claude',
		cwd: '/repo',
		prompts: [],
		busy: false,
		promptCaps: { image: true, embeddedContext: true },
		speech: { beginTurn() {}, speakStream() {}, hear: async () => null, deviceVoice: () => false },
		conversations: { remember() {} },
		lifecycle: { exclusive: async (fn) => await fn(), startSession: async () => {} },
		permissions: { drop() {} },
		config: { hasPending: false },
		keeping: { scheduleSave() {} },
		voiceMode: false,
		notice() {},
		conn: {
			request: async (method, params) => {
				reqs.push({ method, params });
				if (method === '_webacp/file/upload') {
					return {
						path: '/repo/files/uploads/brief.docx',
						extracted: { format: 'docx', markdown: 'Contract summary' }
					};
				}
				return { stopReason: 'end_turn' };
			}
		}
	};
	const turns = new Turns(chat);
	await turns.send('Review this', [
		{
			id: 1,
			name: 'brief.docx',
			mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			size: 512,
			kind: 'other',
			base64: btoa('fake-docx')
		}
	]);
	const sent = reqs.find((r) => r.method === 'session/prompt').params.prompt;
	assert.match(sent[1].text, /<extracted-document name="brief\.docx" format="docx">/);
	assert.match(sent[1].text, /Contract summary/);
});
