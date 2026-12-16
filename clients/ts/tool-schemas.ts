// MCP input schemas shared by the demo and GenUI. Each page builds its own
// declarations. Labels, permissions and execution belong to the page.
export const object = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });

/** ask_user in the demo, ui_ask in GenUI. */
export function askSchema() {
	return object({
		title: { type: 'string' },
		message: { type: 'string', description: 'Markdown shown above the fields.' },
		options: { type: 'array', items: { type: 'string' }, description: 'Choices as buttons (instead of fields).' },
		fields: {
			type: 'array',
			items: object(
				{
					name: { type: 'string' },
					label: { type: 'string' },
					type: { type: 'string' },
					options: { type: 'array', items: { type: 'string' } },
					required: { type: 'boolean' },
					placeholder: { type: 'string' },
					default: {},
					min: { type: 'number' },
					max: { type: 'number' },
					step: { type: 'number' },
				},
				['name'],
			),
		},
		submitLabel: { type: 'string' },
	});
}

export const deviceSchemas = Object.freeze({
	device_info: () => ({
		description: "The person's browser and device: language, time zone and local time, screen and window size, color scheme, platform, online state, battery if known.",
		inputSchema: object(),
	}),
	get_location: () => ({
		description: "The person's current location from the browser (the browser asks them first).",
		inputSchema: object({ precise: { type: 'boolean', description: 'Ask for high accuracy (GPS).' } }),
	}),
	clipboard_read: () => ({
		description: "Read the text on the person's clipboard (the browser may ask them).",
		inputSchema: object(),
	}),
	clipboard_write: () => ({
		description: "Put text on the person's clipboard, ready to paste.",
		inputSchema: object({ text: { type: 'string' } }, ['text']),
	}),
	notify: () => ({
		description: 'Show a system notification (useful when a long task finishes); falls back to a toast if notifications are off.',
		inputSchema: object({ title: { type: 'string' }, body: { type: 'string' } }, ['title']),
	}),
	take_photo: () => ({
		description: "Take a photo with the person's camera: they see a preview in the conversation and press the shutter. Returns the image.",
		inputSchema: object({ facing: { type: 'string', enum: ['user', 'environment'], description: 'Front (user) or back camera.' } }),
	}),
	pick_files: () => ({
		description: 'Ask the person to choose files in the browser (from any device they use, e.g. a phone). Returns text files as text and images as images; other files by name and size.',
		inputSchema: object({ accept: { type: 'string', description: 'e.g. "image/*" or ".csv,.txt"' }, multiple: { type: 'boolean' } }),
	}),
	speak: () => ({
		description: "Read text aloud with the browser's speech synthesis.",
		inputSchema: object({ text: { type: 'string' }, lang: { type: 'string', description: 'BCP 47, e.g. "en-US", "zh-CN".' } }, ['text']),
	}),
	open_url: () => ({
		description: 'Offer to open a link in a new browser tab; the person clicks to open it.',
		inputSchema: object({ url: { type: 'string' } }, ['url']),
	}),
});
