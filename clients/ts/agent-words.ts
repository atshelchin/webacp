// The words agents give their own choices (permission answers, modes, thinking effort), in the
// person's language. Agents send them in English only; a word not known here stays the agent's,
// because a wrong translation of a permission is worse than an English one. Shared by the
// webacp.dev demo (web/) and GenUI (genui/).

export type AgentLang = 'en' | 'zh';

const ZH_MODE_NAMES: Record<string, { name: string; description: string }> = {
	default: { name: '默认询问', description: '编辑文件与执行命令前先经你确认。' },
	'accept-edits': { name: '自动允许编辑', description: '工作区内的文件修改直接放行，其余操作仍询问。' },
	acceptEdits: { name: '自动允许编辑', description: '工作区内的文件修改直接放行，其余操作仍询问。' },
	auto: { name: '智能放行 (Auto)', description: '常规修改与安全命令自动放行，高风险操作前仍询问。' },
	plan: { name: '仅规划 (Plan)', description: '先制定详细方案，执行敏感操作前先询问。' },
	turbo: { name: '极速全放行 (Turbo)', description: '本次会话所有工具、编辑与命令权限自动允许。' },
	bypassPermissions: { name: '全放行 (Bypass)', description: '跳过所有权限确认直接执行。' },
	fullAccess: { name: '完全访问', description: '跳过权限确认直接执行。' },
	'full-access': { name: '完全访问', description: '跳过权限确认直接执行。' },
	dontAsk: { name: '静默执行', description: '按当前预设策略自动放行，不弹窗询问。' },
	'read-only': { name: '只读模式', description: '写入文件与敏感操作前必须确认。' },
	approve: { name: '逐项确认', description: '每次调用工具前都请求确认。' },
	smart_approve: { name: '智能确认', description: '仅高敏感操作请求确认。' },
	build: { name: '构建模式 (Build)', description: '按预设权限策略执行工具调用。' }
};

export function modeLabel(l: AgentLang, mode: { id: string; name: string }): string {
	if (l === 'zh') return ZH_MODE_NAMES[mode.id]?.name ?? mode.name;
	return mode.name;
}

export function modeDescription(l: AgentLang, mode: { id: string; description?: string }): string | undefined {
	if (l === 'zh') return ZH_MODE_NAMES[mode.id]?.description ?? mode.description;
	return mode.description;
}

const ZH_OPTION_NAMES: Record<string, string> = {
	model: '模型',
	thought_level: '思考强度',
	thinking_effort: '思考强度',
	reasoning_effort: '思考强度',
	reasoningEffort: '思考强度',
	thinking_budget: '思考强度',
	effort: '思考强度',
	'Thinking Level': '思考强度',
	'Thinking effort': '思考强度',
	'Reasoning Effort': '思考强度',
	'Reasoning effort': '思考强度',
	'Thinking Budget': '思考强度',
	Effort: '思考强度',
	Model: '模型'
};

const ZH_THOUGHT_VALUES: Record<string, string> = {
	low: '低',
	medium: '中',
	high: '高',
	xhigh: '超高',
	max: '最高',
	default: '默认',
	off: '关闭',
	minimal: '极简',
	Extra: '超高',
	Low: '低',
	Medium: '中',
	High: '高',
	Default: '默认'
};

export function optionLabel(l: AgentLang, option: { id: string; name: string; category?: string }): string {
	if (l === 'zh') {
		return (
			ZH_OPTION_NAMES[option.id] ??
			ZH_OPTION_NAMES[option.name] ??
			(option.category === 'thought_level' ? '思考强度' : option.category === 'model' ? '模型' : option.name)
		);
	}
	return option.name;
}

export function optionValueLabel(
	l: AgentLang,
	option: { id: string; category?: string },
	item: { value: string; name: string }
): string {
	if (
		l === 'zh' &&
		(option.category === 'thought_level' ||
			option.id === 'thought_level' ||
			option.id === 'effort' ||
			option.id === 'thinking_effort' ||
			option.id === 'reasoning_effort' ||
			option.id === 'reasoningEffort')
	) {
		return ZH_THOUGHT_VALUES[item.value] ?? ZH_THOUGHT_VALUES[item.name] ?? item.name;
	}
	return item.name;
}

const ZH_PERMISSION_LABELS: Record<string, string> = {
	allow: '允许',
	'allow once': '允许一次',
	'allow always': '始终允许',
	'always allow': '始终允许',
	yes: '允许',
	no: '拒绝',
	reject: '拒绝',
	'reject once': '拒绝一次',
	deny: '拒绝',
	cancel: '取消'
};

export function permissionOptionLabel(l: AgentLang, name: string, kind?: string): string {
	if (l !== 'zh') return name;
	const exact = ZH_PERMISSION_LABELS[name.trim().toLowerCase()];
	if (exact) return exact;
	if (kind === 'allow_always' && /^always/i.test(name.trim())) return '始终允许';
	// Claude Code: "Yes, and don't ask again for sw_vers commands".
	const again = /^yes,? and don'?t ask again for (.+?)(?: commands?)?$/i.exec(name.trim());
	if (again) return `允许，${again[1]} 以后不再问`;
	if (/^yes,? (?:and )?allow all edits/i.test(name.trim())) return '允许，这次的修改都不再问';
	return name;
}
