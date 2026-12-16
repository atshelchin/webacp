// Export the current conversation thread into clean, readable Markdown.

import type { Item } from './types.ts';
import { said } from './util.ts';

type Exportable = {
	items: Item[];
	agentName?: string;
	cwd?: string;
	conversation?: string;
	history?: { sessionId: string; title: string }[];
};

export function conversationToMarkdown(chat: Exportable, lang: 'en' | 'zh' = 'en'): { filename: string; markdown: string } {
	const zh = lang === 'zh';
	const matched = chat.conversation ? chat.history?.find((h) => h.sessionId === chat.conversation) : undefined;
	const firstUser = chat.items.find((i): i is Extract<Item, { kind: 'user' }> => i.kind === 'user' && !!i.text)?.text;
	const rawTitle = matched ? said(matched.title) : firstUser?.slice(0, 48).trim() || (zh ? 'webacp 对话记录' : 'webacp conversation');
	const title = rawTitle.replace(/\s+/g, ' ').trim();
	const agent = chat.agentName || 'Agent';

	const lines: string[] = [`# ${title}`, ''];
	lines.push(`- **${zh ? 'Agent' : 'Agent'}**: ${agent}`);
	if (chat.cwd) lines.push(`- **${zh ? '工作目录' : 'Folder'}**: \`${chat.cwd}\``);
	lines.push(`- **${zh ? '导出时间' : 'Exported'}**: ${new Date().toISOString()}`);
	lines.push('');

	for (const item of chat.items) {
		if (item.kind === 'user') {
			lines.push(`## ${zh ? '用户' : 'User'}`, '');
			if (item.attachments?.length) {
				lines.push(item.attachments.map((a) => `> [${a.kind}] \`${a.name}\``).join('\n'));
				lines.push('');
			}
			if (item.text) lines.push(item.text, '');
		} else if (item.kind === 'agent') {
			lines.push(`## ${agent}`, '');
			lines.push(item.text, '');
		} else if (item.kind === 'tool') {
			lines.push(`- \`[${item.status}] ${item.title}\``);
		} else if (item.kind === 'plan' && item.entries.length) {
			lines.push(`### ${zh ? '执行计划' : 'Plan'}`, '');
			for (const entry of item.entries) {
				const mark = entry.status === 'completed' ? 'x' : ' ';
				lines.push(`- [${mark}] ${entry.content}`);
			}
			lines.push('');
		} else if (item.kind === 'notice') {
			lines.push(`> *${item.text}*`, '');
		}
	}

	const slug = title
		.toLowerCase()
		.replace(/[^\p{L}\p{N}_-]+/gu, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
	return {
		filename: `${slug || 'conversation'}.md`,
		markdown: lines.join('\n').replace(/\n{3,}/g, '\n\n')
	};
}

export function downloadMarkdown(filename: string, markdown: string) {
	const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	a.click();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
