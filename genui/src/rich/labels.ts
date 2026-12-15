// Visible strings of rich content (English defaults; the shell may localize them with
// setRichLabels in rich.ts). Never agent text.
export const labels = {
	copy: 'Copy',
	copied: 'Copied',
	copyFailed: 'Copy failed',
	copyCode: 'Copy code',
	plainText: 'text',
	drawing: {
		chart: 'Drawing the chart…',
		graph: 'Drawing the graph…',
		mermaid: 'Drawing the diagram…',
		genui: 'Building the interface…',
	} as Record<string, string>,
	unreadable: {
		chart: 'This chart could not be read.',
		graph: 'This graph could not be read.',
		mermaid: 'This diagram could not be drawn.',
		genui: 'This interface could not be read.',
	} as Record<string, string>,
	diagram: 'Diagram',
	enlarge: 'View larger',
	close: 'Close',
	openFile: 'Open {path}',
	openImage: 'Open image',
	truncated: 'This message is too long; only the first part is shown.',
	table: 'Table',
	/** A lazy component whose code did not load (src/core/renderer.ts). */
	loadFailed: 'This part could not be loaded ({type}).',
	retry: 'Retry',
	/** A `speak` action with no voice to read it (src/core/runtime.ts). */
	noVoice: 'No voice is available to read this aloud.',
};

export type RichLabels = typeof labels;
