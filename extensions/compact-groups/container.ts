import { isAssistantMessage, isToolRow } from "./grouping.ts";
import { GroupingRenderer, type GroupingRendererOptions, type MouseEventLike } from "./renderer.ts";

const PATCH = Symbol.for("compact-groups.installed.v1");

function isContainerLike(value: any): boolean {
	return (
		!!value &&
		typeof value === "object" &&
		Array.isArray(value.children) &&
		typeof value.addChild === "function" &&
		typeof value.removeChild === "function" &&
		typeof value.clear === "function" &&
		typeof value.render === "function"
	);
}

function hasChatRows(container: any): boolean {
	return (
		Array.isArray(container?.children) &&
		container.children.some((child: any) => isToolRow(child) || isAssistantMessage(child))
	);
}

/**
 * Finds the transcript's chat container from the TUI object.
 *
 * Primary signal: the document container holds three containers (header, loaded resources, chat).
 * The third child is the chat container, unless another container matches and holds real chat rows.
 * Fallback: any container whose children look like chat rows.
 */
export function findChatContainer(tui: any): any | undefined {
	if (!tui || typeof tui !== "object") return undefined;
	const roots: any[] = [];
	if (Array.isArray(tui.children)) roots.push(...tui.children);
	if (tui.layoutRoot && typeof tui.layoutRoot === "object") roots.push(tui.layoutRoot);
	if (tui.child && typeof tui.child === "object") roots.push(tui.child);

	const seen = new Set<any>();
	const queue = roots.slice();
	const candidates: any[] = [];
	const rowContainers: any[] = [];
	for (let index = 0; index < queue.length; index++) {
		const node = queue[index];
		if (!node || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		const children = node.children;
		if (!Array.isArray(children)) continue;
		if (children.length === 3 && children.every(isContainerLike)) {
			candidates.push(children[2]);
		}
		if (hasChatRows(node)) rowContainers.push(node);
		for (const child of children) queue.push(child);
	}

	return (
		candidates.find(hasChatRows) ??
		rowContainers.find(isContainerLike) ??
		candidates[0] ??
		rowContainers[0]
	);
}

export interface InstalledGrouping {
	chat: any;
	renderer: GroupingRenderer;
	dispose: () => void;
}

export function installGrouping(chat: any, options: GroupingRendererOptions): InstalledGrouping {
	const existing = chat[PATCH] as InstalledGrouping | undefined;
	if (existing && typeof existing.dispose === "function" && existing.chat === chat) {
		existing.dispose();
	}

	const hadOwnRender = Object.prototype.hasOwnProperty.call(chat, "render");
	const originalRender = chat.render;
	const hadOwnHandleMouse = Object.prototype.hasOwnProperty.call(chat, "handleMouse");
	const originalHandleMouse = chat.handleMouse;

	const renderer = new GroupingRenderer(chat, options);
	chat.render = (width: number) => renderer.render(width);
	chat.handleMouse = (event: MouseEventLike) => renderer.handleMouse(event);

	const installed: InstalledGrouping = {
		chat,
		renderer,
		dispose() {
			if (chat[PATCH] !== installed) return;
			if (hadOwnRender) chat.render = originalRender;
			else delete chat.render;
			if (hadOwnHandleMouse) chat.handleMouse = originalHandleMouse;
			else delete chat.handleMouse;
			delete chat[PATCH];
		},
	};
	chat[PATCH] = installed;
	return installed;
}
