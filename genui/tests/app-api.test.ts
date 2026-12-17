import { describe, expect, test } from 'bun:test';
import { appApiCapability } from '../src/chat/app-api.ts';
import { browserCodec, formatUploadedAttachmentPrompt, isText, officeDocumentKind, readAttachment } from '../src/chat/attachments.ts';
import { parseFrameMessage } from '../src/widget/messages.ts';

describe('genui app API & document extraction helpers', () => {
	test('parseFrameMessage validates widget api calls and drops invalid inputs', () => {
		expect(
			parseFrameMessage({
				t: 'api',
				id: 7,
				path: ' /todos ',
				method: 'post',
				query: { tag: 'work' },
				body: { title: 'Ship it' },
			}),
		).toEqual({
			t: 'api',
			id: 7,
			path: '/todos',
			method: 'POST',
			query: { tag: 'work' },
			body: { title: 'Ship it' },
		});

		expect(parseFrameMessage({ t: 'api', id: 1, path: '' })).toBeNull();
		expect(parseFrameMessage({ t: 'api', id: 1, path: '/ok', method: 'BAD METHOD!' })).toBeNull();
		expect(parseFrameMessage({ t: 'api', id: 1, path: '/ok', extra: 1 })).toBeNull();
		expect(parseFrameMessage({ t: 'api', id: 1, path: '/ok', query: { a: 123 } })).toBeNull();
	});

	test('appApiCapability calls conversation endpoint and returns state updates', async () => {
		const calls: unknown[] = [];
		const fakeHub = {
			current: {
				peek: () => ({
					async callAppApi(req: unknown) {
						calls.push(req);
						return { status: 200, ok: true, headers: {}, body: [{ id: 1, title: 'Buy milk' }] };
					},
				}),
			},
		};
		const cap = appApiCapability(() => fakeHub as any);
		const res = await cap.handler(
			{ path: '/todos', method: 'get', query: { done: '0' }, into: 'todos', toast: 'Loaded' },
			{} as any,
		);
		expect(calls).toEqual([{ path: '/todos', method: 'GET', query: { done: '0' } }]);
		expect(res).toEqual({ state: { todos: [{ id: 1, title: 'Buy milk' }] }, toast: 'Loaded' });

		const failCap = appApiCapability(
			() =>
				({
					current: {
						peek: () => ({
							async callAppApi() {
								return { status: 400, ok: false, headers: {}, body: { error: 'Title required' } };
							},
						}),
					},
				}) as any,
		);
		await expect(failCap.handler({ path: '/todos', method: 'POST' }, {} as any)).rejects.toThrow('Title required');
	});

	test('officeDocumentKind and formatUploadedAttachmentPrompt format Office metadata consistently', async () => {
		expect(officeDocumentKind('', 'budget.xlsx')).toBe('sheet');
		expect(officeDocumentKind('', 'slides.ppt')).toBe('slides');
		expect(isText({ type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name: 'metrics.xlsx' })).toBe(false);
		expect(isText({ type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: 'spec.docx' })).toBe(false);
		expect(isText({ type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', name: 'deck.pptx' })).toBe(false);
		expect(isText({ type: 'application/xml', name: 'feed.xml' })).toBe(true);
		const ooxmlAtt = await readAttachment(
			new File([new Uint8Array([80, 75, 3, 4])], 'metrics.xlsx', {
				type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
			}),
			browserCodec,
		);
		expect(ooxmlAtt.kind).toBe('other');
		const msg = formatUploadedAttachmentPrompt('budget.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 2048, '/app/files/budget.xlsx', {
			format: 'xlsx',
			markdown: '| Item | Cost |\n| Cloud | 120 |',
		});
		expect(msg).toContain('<extracted-document name="budget.xlsx" format="xlsx">');
		expect(msg).toContain('| Cloud | 120 |');
	});
});
