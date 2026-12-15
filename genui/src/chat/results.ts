// MCP CallToolResult helpers for the page tools (§3.6).
import { isObject } from './util.ts';

export type ToolResult = { content: any[]; isError?: boolean; structuredContent?: Record<string, unknown> };

export const text = (value: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) });

/** JSON as text; `structuredContent` only for a plain object (MCP; agents reject anything else). */
export const json = (value: unknown): ToolResult => ({
	content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
	...(isObject(value) ? { structuredContent: value } : {}),
});

export const toolError = (value: string, extra: Record<string, unknown> = {}): ToolResult => ({ content: [{ type: 'text', text: value }], structuredContent: { ok: false, ...extra }, isError: true });

export const object = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
