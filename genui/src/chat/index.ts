// The chat core: a UI-free conversation engine over WebACP. Views start here;
// the API is described in ./types.ts.
export { createHub } from './hub.ts';
export type * from './types.ts';
export { formatSeconds, MAX_SECONDS } from './voice-base.ts';
export {
	attachmentBadgeLabel,
	attachmentPreviewKind,
	formatSize,
	isExtractableDocument,
	lineCount,
	officeDocumentKind,
	PASTE_CARD_CHARS,
	PASTE_CARD_LINES,
} from './attachments.ts';
export type { ExtractedDoc, ExtractedSheet, ExtractedSlide, OfficeDocumentKind } from './attachments.ts';
export { parseInvitation } from '../../../clients/ts/invitation.ts';
// The agent-facing instructions are ./instructions.ts, a chunk (not re-exported here: that would put them in the page's entry).
export { ALL_TOOLS } from './tools.ts';
