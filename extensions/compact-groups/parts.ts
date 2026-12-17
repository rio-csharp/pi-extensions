/**
 * Splits an AssistantMessageComponent into its thinking part and its visible part,
 * so a reply that has both can fold its thinking into the group and still show its text.
 * Falls back to undefined when the component shape is not the expected one.
 */

export type AssistantPartKind = "thinking" | "text";

export interface AssistantPart {
	readonly partKind: AssistantPartKind;
	readonly isStreaming: boolean;
	render(width: number): string[];
	handleMouse(event: any): any;
}

interface ChildEntry {
	child: any;
	y0: number;
	y1: number;
}

interface SplitChildren {
	thinking: any[];
	text: any[];
}

function isSpacer(child: any): boolean {
	return (
		!!child &&
		typeof child === "object" &&
		typeof child.lines === "number" &&
		typeof child.setLines === "function"
	);
}

/** AssistantMessageComponent wraps thinking blocks (hidden label or Markdown) in a MouseRegion. */
function isThinkingRegion(child: any): boolean {
	return !!child && typeof child === "object" && typeof child.onMouse === "function" && "child" in child;
}

function renderComponent(component: any, width: number): string[] {
	if (!component || typeof component.render !== "function") return [];
	const lines = component.render(width);
	return Array.isArray(lines) ? lines : [];
}

/**
 * Spacers belong to the block they precede, so the split keeps the original spacing.
 * Returns undefined unless both a thinking region and other content exist.
 */
function splitChildren(component: any): SplitChildren | undefined {
	const children = component?.contentContainer?.children;
	if (!Array.isArray(children) || children.length === 0) return undefined;

	const thinking: any[] = [];
	const text: any[] = [];
	const pending: any[] = [];
	for (const child of children) {
		if (isSpacer(child)) {
			pending.push(child);
			continue;
		}
		const target = isThinkingRegion(child) ? thinking : text;
		target.push(...pending, child);
		pending.length = 0;
	}
	if (pending.length > 0) text.push(...pending);
	if (thinking.length === 0 || text.length === 0) return undefined;
	return { thinking, text };
}

class AssistantPartView implements AssistantPart {
	readonly partKind: AssistantPartKind;
	private readonly component: any;
	private layout: { width: number; entries: ChildEntry[] } | undefined;

	constructor(component: any, partKind: AssistantPartKind) {
		this.component = component;
		this.partKind = partKind;
	}

	get isStreaming(): boolean {
		return this.component.isStreaming === true;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const lines: string[] = [];
		const entries: ChildEntry[] = [];
		for (const child of this.selectChildren()) {
			const childLines = renderComponent(child, safeWidth);
			const y0 = lines.length;
			for (const line of childLines) lines.push(line);
			if (childLines.length > 0) entries.push({ child, y0, y1: lines.length });
		}
		this.layout = { width: safeWidth, entries };
		return lines;
	}

	handleMouse(event: any): any {
		if (!event || typeof event.y !== "number" || event.y < 0) return undefined;
		const width =
			typeof event.width === "number" && event.width > 0
				? Math.max(1, Math.floor(event.width))
				: (this.layout?.width ?? 80);
		if (!this.layout || this.layout.width !== width) this.render(width);

		const y = Math.floor(event.y);
		for (const entry of this.layout?.entries ?? []) {
			if (y < entry.y0 || y >= entry.y1) continue;
			if (!entry.child || typeof entry.child.handleMouse !== "function") return undefined;
			return entry.child.handleMouse({ ...event, y: y - entry.y0, height: entry.y1 - entry.y0 });
		}
		return undefined;
	}

	private selectChildren(): any[] {
		const children = splitChildren(this.component);
		if (!children) return [];
		return this.partKind === "thinking" ? children.thinking : children.text;
	}
}

const partCache = new WeakMap<object, { thinking: AssistantPartView; text: AssistantPartView }>();

export function assistantParts(component: any): { thinking: AssistantPart; text: AssistantPart } | undefined {
	if (!component || typeof component !== "object") return undefined;
	const cached = partCache.get(component);
	if (cached) return cached;
	if (!splitChildren(component)) return undefined;

	const parts = {
		thinking: new AssistantPartView(component, "thinking"),
		text: new AssistantPartView(component, "text"),
	};
	partCache.set(component, parts);
	return parts;
}

export function isAssistantPart(value: any): value is AssistantPart {
	return (
		!!value &&
		typeof value === "object" &&
		typeof value.render === "function" &&
		(value.partKind === "thinking" || value.partKind === "text")
	);
}
