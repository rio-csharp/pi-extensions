import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { buildBlocks, formatGroupSummary, summarizeGroup, type ToolTimings } from "./grouping.ts";

export interface MouseEventLike {
	type: string;
	button: string;
	x: number;
	y: number;
	screenX: number;
	screenY: number;
	width: number;
	height: number;
	[property: string]: unknown;
}

export interface GroupingRendererOptions {
	requestRender: () => void;
	getTheme: () => Theme;
	/** Tool start/end times, used for the group's wall-clock duration. */
	getToolTimings?: () => ToolTimings;
	/** Called when a group starts or stops running, so the host can drive a repaint timer. */
	onRunningChange?: (running: boolean) => void;
}

interface BoundaryRenderBlock {
	kind: "boundary";
	child: any;
	lines: readonly string[];
}

interface GroupRenderBlock {
	kind: "group";
	key: any;
	items: any[];
	expanded: boolean;
	headerLine: string;
	childParts?: Array<{ item: any; lines: readonly string[] }>;
}

type RenderBlock = BoundaryRenderBlock | GroupRenderBlock;

interface HeaderLayout {
	kind: "header";
	key: any;
	y0: number;
	y1: number;
	height: number;
}

interface ChildLayout {
	kind: "child";
	child: any;
	y0: number;
	y1: number;
	height: number;
}

type LayoutEntry = HeaderLayout | ChildLayout;

interface Cache {
	width: number;
	blocks: RenderBlock[];
	lines: string[];
	layout: LayoutEntry[];
}

function safeRenderLines(component: any, width: number): readonly string[] {
	if (!component || typeof component.render !== "function") return [];
	const lines = component.render(width);
	return Array.isArray(lines) ? lines : [];
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function sameMembers(a: readonly any[], b: readonly any[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function isBlankLine(line: string): boolean {
	const stripped = line
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
	return stripped.trim().length === 0;
}

/**
 * Renders the chat container's children grouped by message boundaries.
 * The chat container's own `children` array is left untouched, so Pi's add/remove/clear
 * and thinking/expansion loops keep working on the real components.
 */
export class GroupingRenderer {
	private readonly chat: any;
	private readonly options: GroupingRendererOptions;
	private readonly expanded = new Set<any>();
	private running = false;
	private cache: Cache | undefined;

	constructor(chat: any, options: GroupingRendererOptions) {
		this.chat = chat;
		this.options = options;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const children: any[] = Array.isArray(this.chat.children) ? this.chat.children : [];
		const blocks = buildBlocks(children);
		const theme = this.options.getTheme();
		const timings = this.options.getToolTimings?.();
		const now = Date.now();
		const rendered: RenderBlock[] = [];
		const liveKeys = new Set<any>();
		let anyRunning = false;

		for (const block of blocks) {
			if (block.kind === "boundary") {
				rendered.push({ kind: "boundary", child: block.child, lines: safeRenderLines(block.child, safeWidth) });
				continue;
			}
			liveKeys.add(block.key);
			const expanded = this.expanded.has(block.key);
			const summary = summarizeGroup(block.items, { timings, now });
			if (summary.running) anyRunning = true;
			const headerLine = truncateToWidth(formatGroupSummary(summary, theme, expanded), safeWidth, "");
			if (!expanded) {
				rendered.push({ kind: "group", key: block.key, items: block.items, expanded: false, headerLine });
			} else {
				const childParts = block.items.map((item) => ({
					item,
					lines: safeRenderLines(item, safeWidth),
				}));
				rendered.push({ kind: "group", key: block.key, items: block.items, expanded: true, headerLine, childParts });
			}
		}

		for (const key of this.expanded) {
			if (!liveKeys.has(key)) this.expanded.delete(key);
		}
		this.setRunning(anyRunning);

		if (this.cache && this.matchesCache(this.cache, safeWidth, rendered)) {
			return this.cache.lines;
		}

		const lines: string[] = [];
		const layout: LayoutEntry[] = [];
		for (const block of rendered) {
			if (block.kind === "boundary") {
				const y0 = lines.length;
				for (const line of block.lines) lines.push(line);
				if (block.lines.length > 0) {
					layout.push({ kind: "child", child: block.child, y0, y1: lines.length, height: block.lines.length });
				}
				continue;
			}

			// Keep one blank line between the previous block and the group header.
			if (lines.length > 0 && !isBlankLine(lines[lines.length - 1] ?? "")) lines.push("");
			const headerY0 = lines.length;
			lines.push(block.headerLine);
			layout.push({ kind: "header", key: block.key, y0: headerY0, y1: headerY0 + 1, height: 1 });

			if (block.expanded && block.childParts) {
				for (const part of block.childParts) {
					const y0 = lines.length;
					for (const line of part.lines) lines.push(line);
					if (part.lines.length > 0) {
						layout.push({ kind: "child", child: part.item, y0, y1: lines.length, height: part.lines.length });
					}
				}
			}
		}

		this.cache = { width: safeWidth, blocks: rendered, lines, layout };
		return lines;
	}

	handleMouse(event: MouseEventLike): any {
		if (!event || typeof event.y !== "number" || event.y < 0) return undefined;
		const width =
			typeof event.width === "number" && event.width > 0 ? Math.max(1, Math.floor(event.width)) : undefined;
		if (!this.cache || (width !== undefined && this.cache.width !== width)) {
			this.render(width ?? this.cache?.width ?? 80);
		}

		const y = Math.floor(event.y);
		const layout = this.cache?.layout ?? [];
		for (const entry of layout) {
			if (y < entry.y0 || y >= entry.y1) continue;
			if (entry.kind === "header") {
				if (event.button === "left" && event.type === "press") {
					return { handled: true };
				}
				if (event.type === "click" && event.button === "left") {
					if (this.expanded.has(entry.key)) this.expanded.delete(entry.key);
					else this.expanded.add(entry.key);
					this.cache = undefined;
					this.options.requestRender();
					return { handled: true, render: true };
				}
				return undefined;
			}
			const child = entry.child;
			if (!child || typeof child.handleMouse !== "function") return undefined;
			const localEvent: MouseEventLike = { ...event, y: y - entry.y0, height: entry.height };
			return child.handleMouse(localEvent);
		}
		return undefined;
	}

	private setRunning(running: boolean): void {
		if (this.running === running) return;
		this.running = running;
		this.options.onRunningChange?.(running);
	}

	private matchesCache(cache: Cache, width: number, blocks: RenderBlock[]): boolean {
		if (cache.width !== width || cache.blocks.length !== blocks.length) return false;
		for (let i = 0; i < blocks.length; i++) {
			const prev = cache.blocks[i];
			const next = blocks[i];
			if (prev.kind !== next.kind) return false;
			if (prev.kind === "boundary" && next.kind === "boundary") {
				if (prev.child !== next.child || !sameLines(prev.lines, next.lines)) return false;
				continue;
			}
			if (prev.kind === "group" && next.kind === "group") {
				if (prev.key !== next.key || prev.expanded !== next.expanded) return false;
				if (prev.headerLine !== next.headerLine || !sameMembers(prev.items, next.items)) return false;
				if (prev.expanded) {
					const prevParts = prev.childParts ?? [];
					const nextParts = next.childParts ?? [];
					if (prevParts.length !== nextParts.length) return false;
					for (let j = 0; j < prevParts.length; j++) {
						if (prevParts[j].item !== nextParts[j].item) return false;
						if (!sameLines(prevParts[j].lines, nextParts[j].lines)) return false;
					}
				}
				continue;
			}
			return false;
		}
		return true;
	}
}
