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

/**
 * Finds the transcript's chat container from the TUI object.
 *
 * The document container holds exactly three containers: header, loaded resources, chat.
 * Fallback: walk the tree until a container with chat rows is found.
 */
export function findChatContainer(tui: any): any | undefined {
	if (!tui || typeof tui !== "object") return undefined;
	const roots: any[] = [];
	if (Array.isArray(tui.children)) roots.push(...tui.children);
	if (tui.layoutRoot && typeof tui.layoutRoot === "object") roots.push(tui.layoutRoot);
	if (tui.child && typeof tui.child === "object") roots.push(tui.child);

	const seen = new Set<any>();
	const queue = roots.slice();
	while (queue.length > 0) {
		const node = queue.shift();
		if (!node || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		const children = node.children;
		if (!Array.isArray(children)) continue;
		if (children.length === 3 && children.every(isContainerLike)) {
			return children[2];
		}
		for (const child of children) queue.push(child);
	}
	return undefined;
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
