import type { Theme } from "@earendil-works/pi-coding-agent";
import { assistantParts, isAssistantPart } from "./parts.ts";

export interface GroupSummary {
	toolCalls: number;
	errors: number;
	durationMs: number;
	hasThinking: boolean;
	running: boolean;
}

/** When a tool call started and, if it finished, when it ended. */
export interface ToolTiming {
	startedAt: number;
	endedAt?: number;
}

export type ToolTimings = ReadonlyMap<string, ToolTiming>;

export interface GroupSummaryOptions {
	timings?: ToolTimings;
	now?: number;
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

export function assistantHasThinking(child: any): boolean {
	const content = child?.lastMessage?.content;
	if (!Array.isArray(content)) return false;
	return content.some(
		(block: any) => block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim().length > 0,
	);
}

export function isGroupable(child: any): boolean {
	if (isToolRow(child)) return true;
	if (isAssistantMessage(child)) return !assistantShowsMessage(child);
	return false;
}

/** Stable for a group even when a leading thinking message leaves the group. */
export function groupKey(items: readonly any[]): any {
	for (const item of items) {
		if (isToolRow(item)) return `tool:${item.toolCallId}`;
	}
	return items[0];
}

export function buildBlocks(children: readonly any[]): ChatBlock[] {
	const blocks: ChatBlock[] = [];
	let items: any[] | null = null;
	const flush = () => {
		if (items && items.length > 0) {
			blocks.push({ kind: "group", key: groupKey(items), items });
			items = null;
		}
	};
	const pushGroupItem = (item: any) => {
		items ??= [];
		items.push(item);
	};

	for (const child of children) {
		if (isGroupable(child)) {
			pushGroupItem(child);
			continue;
		}
		if (isAssistantMessage(child) && assistantHasThinking(child)) {
			const parts = assistantParts(child);
			if (parts) {
				// Thinking joins the group; the visible reply closes it.
				pushGroupItem(parts.thinking);
				flush();
				blocks.push({ kind: "boundary", child: parts.text });
				continue;
			}
		}
		flush();
		blocks.push({ kind: "boundary", child });
	}
	flush();
	return blocks;
}

export function summarizeGroup(items: readonly any[], options: GroupSummaryOptions = {}): GroupSummary {
	const { timings, now = Date.now() } = options;
	let toolCalls = 0;
	let errors = 0;
	let totalToolMs = 0;
	let firstStart = Infinity;
	let lastEnd = -Infinity;
	let hasTiming = false;
	let hasThinking = false;
	let running = false;

	for (const item of items) {
		if (isToolRow(item)) {
			toolCalls++;
			const result = item.result;
			if (result && typeof result === "object") {
				if (result.isError === true) errors++;
				if (typeof result.durationMs === "number" && Number.isFinite(result.durationMs) && result.durationMs > 0) {
					totalToolMs += result.durationMs;
				}
			}
			if (item.isPartial === true) running = true;
			const timing = timings?.get(item.toolCallId);
			if (timing) {
				hasTiming = true;
				if (timing.startedAt < firstStart) firstStart = timing.startedAt;
				const end = timing.endedAt ?? now;
				if (end > lastEnd) lastEnd = end;
			}
			continue;
		}
		if (isAssistantPart(item)) {
			if (item.partKind === "thinking") hasThinking = true;
			if (item.isStreaming) running = true;
			continue;
		}
		if (isAssistantMessage(item)) {
			if (item.isStreaming === true) running = true;
			if (assistantHasThinking(item)) hasThinking = true;
		}
	}

	// Wall-clock group time when timings exist (parallel tools overlap); older rows fall back to summed durations.
	const wallClockMs = lastEnd >= firstStart ? lastEnd - firstStart : 0;
	return { toolCalls, errors, durationMs: hasTiming ? wallClockMs : totalToolMs, hasThinking, running };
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
