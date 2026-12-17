import type { Theme } from "@earendil-works/pi-coding-agent";

export interface GroupSummary {
	toolCalls: number;
	errors: number;
	durationMs: number;
	hasThinking: boolean;
	running: boolean;
}

export interface BoundaryBlock {
	kind: "boundary";
	child: any;
}

export interface GroupBlock {
	kind: "group";
	key: any;
	items: any[];
}

export type ChatBlock = BoundaryBlock | GroupBlock;

export function isToolRow(child: any): boolean {
	return (
		!!child &&
		typeof child === "object" &&
		typeof child.toolName === "string" &&
		typeof child.toolCallId === "string" &&
		typeof child.updateResult === "function" &&
		typeof child.setExpanded === "function"
	);
}

export function isAssistantMessage(child: any): boolean {
	return (
		!!child &&
		typeof child === "object" &&
		typeof child.updateContent === "function" &&
		typeof child.setHideThinkingBlock === "function" &&
		typeof child.setHiddenThinkingLabel === "function"
	);
}

export function assistantShowsMessage(child: any): boolean {
	const message = child.lastMessage;
	if (!message || typeof message !== "object") return false;
	const content = Array.isArray(message.content) ? message.content : [];
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
			return true;
		}
	}
	const hasToolCalls = content.some((block: any) => block?.type === "toolCall");
	if (!hasToolCalls) {
		const stopReason = message.stopReason;
		if (stopReason === "error" || stopReason === "aborted" || stopReason === "length") return true;
	}
	return false;
}

export function isGroupable(child: any): boolean {
	if (isToolRow(child)) return true;
	if (isAssistantMessage(child)) return !assistantShowsMessage(child);
	return false;
}

export function buildBlocks(children: readonly any[]): ChatBlock[] {
	const blocks: ChatBlock[] = [];
	let items: any[] | null = null;
	const flush = () => {
		if (items && items.length > 0) {
			blocks.push({ kind: "group", key: items[0], items });
			items = null;
		}
	};
	for (const child of children) {
		if (isGroupable(child)) {
			items ??= [];
			items.push(child);
		} else {
			flush();
			blocks.push({ kind: "boundary", child });
		}
	}
	flush();
	return blocks;
}

export function summarizeGroup(items: readonly any[], runningExtraMs = 0): GroupSummary {
	let toolCalls = 0;
	let errors = 0;
	let durationMs = 0;
	let hasThinking = false;
	let running = false;

	for (const item of items) {
		if (isToolRow(item)) {
			toolCalls++;
			const result = item.result;
			if (result && typeof result === "object") {
				if (result.isError === true) errors++;
				if (typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs > 0) {
					durationMs += result.durationMs;
				}
			}
			if (item.isPartial === true) running = true;
			continue;
		}
		if (isAssistantMessage(item)) {
			if (item.isStreaming === true) running = true;
			const content = item.lastMessage?.content;
			if (Array.isArray(content)) {
				for (const block of content) {
					if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim().length > 0) {
						hasThinking = true;
						break;
					}
				}
			}
		}
	}

	durationMs += Math.max(0, runningExtraMs);
	return { toolCalls, errors, durationMs, hasThinking, running };
}

export function formatElapsed(milliseconds: number): string {
	if (milliseconds < 1000) return `${Math.max(0, Math.round(milliseconds))}ms`;
	return `${(milliseconds / 1000).toFixed(1)}s`;
}

export function formatGroupSummary(summary: GroupSummary, theme: Theme, expanded: boolean): string {
	const glyph = theme.fg("dim", expanded ? "▾" : "▸");
	const parts: string[] = [];
	if (summary.toolCalls > 0) {
		const label = `${summary.toolCalls} tool call${summary.toolCalls === 1 ? "" : "s"}`;
		parts.push(theme.fg("toolTitle", theme.bold(label)));
	} else if (summary.hasThinking) {
		parts.push(theme.fg("toolTitle", theme.bold("thinking")));
	} else {
		parts.push(theme.fg("toolTitle", theme.bold("activity")));
	}
	if (summary.errors > 0) {
		parts.push(theme.fg("error", `${summary.errors} error${summary.errors === 1 ? "" : "s"}`));
	}
	if (summary.running) {
		parts.push(theme.fg("accent", "running"));
	}
	if (summary.durationMs > 0) {
		parts.push(theme.fg("dim", formatElapsed(summary.durationMs)));
	}
	return `${glyph} ${parts.join(theme.fg("dim", " · "))}`;
}
