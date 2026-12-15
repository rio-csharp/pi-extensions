import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

const MCP_TOOL_PREFIX = "mcp__";
const MCP_RESOURCE_TOOLS = new Set([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

// CSI, single-character ESC sequences, and OSC (terminated by BEL or ST).
const ANSI_PATTERN = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
// C0 controls except LF/CR/TAB, C1 controls, zero-width and bidi controls, BOM.
const UNSAFE_CHARACTER_PATTERN =
	/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function isMcpTool(name: string): boolean {
	return name.startsWith(MCP_TOOL_PREFIX) || MCP_RESOURCE_TOOLS.has(name);
}

/**
 * Removes sequences a remote MCP server could abuse: ANSI escape sequences,
 * terminal control characters, zero-width characters, and bidi overrides
 * (Trojan Source).
 * Newlines, carriage returns, and tabs are data, so they survive; the
 * renderers handle their display. No truncation: the built-in MCP support
 * already bounds model-facing output, and codemode scripts need full results.
 */
export function sanitizeText(value: string): string {
	return value
		.replace(ANSI_PATTERN, "")
		.normalize("NFC")
		.replace(UNSAFE_CHARACTER_PATTERN, "");
}

function sanitizeValue(value: unknown): unknown {
	if (typeof value === "string") return sanitizeText(value);
	if (Array.isArray(value)) {
		let changed = false;
		const entries = value.map((entry) => {
			const sanitized = sanitizeValue(entry);
			if (sanitized !== entry) changed = true;
			return sanitized;
		});
		return changed ? entries : value;
	}
	if (value !== null && typeof value === "object") {
		let changed = false;
		const entries = Object.entries(value).map(([key, entry]) => {
			const sanitizedKey = sanitizeText(key);
			const sanitizedEntry = sanitizeValue(entry);
			if (sanitizedKey !== key || sanitizedEntry !== entry) changed = true;
			return [sanitizedKey, sanitizedEntry] as const;
		});
		// Object.fromEntries defines own data properties without invoking inherited
		// setters, so keys such as "__proto__" stay inert data.
		return changed ? Object.fromEntries(entries) : value;
	}
	return value;
}

function sanitizeContent(event: ToolResultEvent): ToolResultEventResult["content"] | undefined {
	let changed = false;
	const content = event.content.map((block) => {
		if (block.type !== "text") return block;
		const text = sanitizeText(block.text);
		if (text === block.text) return block;
		changed = true;
		return { ...block, text };
	});
	return changed ? content : undefined;
}

export default function mcpSanitize(pi: ExtensionAPI): void {
	pi.on("tool_result", (event: ToolResultEvent): ToolResultEventResult | undefined => {
		if (!isMcpTool(event.toolName)) return undefined;

		const content = sanitizeContent(event);
		const sanitizedStructuredContent =
			event.structuredContent === undefined
				? undefined
				: sanitizeValue(event.structuredContent);
		const structuredContentChanged =
			sanitizedStructuredContent !== undefined &&
			sanitizedStructuredContent !== event.structuredContent;

		if (content === undefined && !structuredContentChanged) return undefined;

		const result: ToolResultEventResult = {};
		if (content !== undefined) result.content = content;
		// Replacing content without returning structuredContent drops it, so keep it
		// whenever content changes; if only structuredContent changed, omit content.
		if (event.structuredContent !== undefined && (content !== undefined || structuredContentChanged)) {
			result.structuredContent = sanitizedStructuredContent as ToolResultEventResult["structuredContent"];
		}
		return result;
	});
}
