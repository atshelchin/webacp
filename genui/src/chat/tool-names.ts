// The page tools' names and groups (kept apart so config validation can check
// `chat.tools` without loading the tools; tests keep it equal to ALL_TOOLS).
export const TOOL_GROUPS = ['interface', 'device', 'schedule'] as const;

export const TOOL_NAMES = [
	'ui_render',
	'ui_patch',
	'ui_get',
	'ui_guide',
	'ui_ask',
	'ui_toast',
	'set_conversation_title',
	'device_info',
	'get_location',
	'clipboard_read',
	'clipboard_write',
	'notify',
	'take_photo',
	'pick_files',
	'speak',
	'open_url',
	'scan_code',
	'schedule_task',
	'list_tasks',
	'remove_task',
] as const;
