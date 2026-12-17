import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { findChatContainer, installGrouping } from "./container.ts";
import { formatElapsed } from "./grouping.ts";
import { GroupingRenderer } from "./renderer.ts";

const identityTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

interface FakeComponent {
	lines: string[];
	clicks: any[];
	render(width: number): string[];
	handleMouse?(event: any): any;
}

function component(lines: string[], clickResult?: any): FakeComponent {
	return {
		lines,
		clicks: [],
		render() {
			return this.lines;
		},
		handleMouse(event: any) {
			this.clicks.push(event);
			return clickResult ?? { handled: true };
		},
	};
}

function toolRow(lines: string[], options: Record<string, any> = {}): any {
	return {
		toolName: "bash",
		toolCallId: "call-1",
		updateResult() {},
		setExpanded() {},
		...options,
		...component(lines, options.clickResult),
	};
}

function assistantTool(lines: string[], options: Record<string, any> = {}): any {
	return {
		updateContent() {},
		setHideThinkingBlock() {},
		setHiddenThinkingLabel() {},
		lastMessage: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hmm" },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: {} },
			],
			stopReason: "toolUse",
		},
		...options,
		...component(lines, options.clickResult),
	};
}

function assistantText(lines: string[]): any {
	return {
		updateContent() {},
		setHideThinkingBlock() {},
		setHiddenThinkingLabel() {},
		lastMessage: { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" },
		...component(lines),
	};
}

function replyWithThinking(text = "Reply"): { reply: any; clicks: () => number } {
	let clicks = 0;
	const spacer = () => ({ lines: 1, setLines() {}, render: () => [""] });
	const region = {
		child: { render: () => ["▸ thinking"], handleMouse: () => undefined },
		onMouse: () => {
			clicks++;
			return { handled: true };
		},
		render() {
			return this.child.render();
		},
		handleMouse() {
			return this.child.handleMouse() ?? this.onMouse();
		},
	};
	const reply = {
		updateContent() {},
		setHideThinkingBlock() {},
		setHiddenThinkingLabel() {},
		lastMessage: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hmm" },
				{ type: "text", text },
			],
			stopReason: "stop",
		},
		contentContainer: { children: [spacer(), region, spacer(), { render: () => [text] }] },
		render: () => ["", "▸ thinking", "", text],
	};
	return { reply, clicks: () => clicks };
}

function createChat(children: any[]) {
	const chat: any = {
		children,
		renders: 0,
		render() {
			return [];
		},
		handleMouse() {
			return undefined;
		},
	};
	return chat;
}

function install(chat: any) {
	let renderRequests = 0;
	const installed = installGrouping(chat, {
		requestRender: () => {
			renderRequests++;
		},
		getTheme: () => identityTheme,
	});
	return { installed, renderRequests: () => renderRequests };
}

test("collapses a group to one header line and keeps assistant text visible", () => {
	const assistant = assistantTool(["thinking row"]);
	const tool = toolRow(["tool row"], { result: { isError: false, durationMs: 4200 } });
	const reply = assistantText(["reply text"]);
	const chat = createChat([{ render: () => ["user message"] }, assistant, tool, reply]);
	install(chat);

	const lines: string[] = chat.render(80);
	assert.deepEqual(lines, ["user message", "", "▸ 1 tool call · 4.2s", "reply text"]);
});

test("clicking the group header expands it, clicking again collapses it", () => {
	const assistant = assistantTool(["thinking row"]);
	const tool = toolRow(["tool row"]);
	const chat = createChat([assistant, tool]);
	const { renderRequests } = install(chat);

	const collapsed = chat.render(80);
	assert.deepEqual(collapsed, ["▸ 1 tool call"]);

	let result = chat.handleMouse({
		type: "click",
		button: "left",
		x: 1,
		y: 0,
		screenX: 1,
		screenY: 0,
		width: 80,
		height: 1,
	});
	assert.equal(result.handled, true);
	assert.equal(renderRequests(), 1);

	const expanded: string[] = chat.render(80);
	assert.deepEqual(expanded, ["▾ 1 tool call", "thinking row", "tool row"]);

	result = chat.handleMouse({
		type: "click",
		button: "left",
		x: 1,
		y: 0,
		screenX: 1,
		screenY: 0,
		width: 80,
		height: 3,
	});
	assert.equal(result.handled, true);
	const collapsedAgain = chat.render(80);
	assert.deepEqual(collapsedAgain, ["▸ 1 tool call"]);
});

test("open state survives when a leading thinking message leaves the group", () => {
	const assistant = assistantTool(["thinking row"]);
	const tool = toolRow(["tool row"], { toolCallId: "call-1" });
	const chat = createChat([assistant, tool]);
	install(chat);

	chat.render(80);
	chat.handleMouse({ type: "click", button: "left", x: 1, y: 0, screenX: 1, screenY: 0, width: 80, height: 1 });

	// Text starts streaming in the leading assistant message, so it becomes a boundary.
	assistant.lastMessage = {
		role: "assistant",
		content: [{ type: "text", text: "Reply" }],
		stopReason: "stop",
	};
	assert.deepEqual(chat.render(80), ["thinking row", "", "▾ 1 tool call", "tool row"]);
});

test("notifies only when the running state changes", () => {
	const changes: boolean[] = [];
	const tool = toolRow(["tool row"], { isPartial: true });
	const chat = createChat([tool]);
	installGrouping(chat, {
		requestRender() {},
		getTheme: () => identityTheme,
		onRunningChange: (running) => changes.push(running),
	});

	chat.render(80);
	chat.render(80);
	tool.isPartial = false;
	chat.render(80);
	assert.deepEqual(changes, [true, false]);
});

test("folds thinking of a visible reply into the group and keeps the text", () => {
	const { reply, clicks } = replyWithThinking();
	const tool = toolRow(["tool row"], { result: { isError: false, durationMs: 500 } });
	const chat = createChat([tool, reply]);
	install(chat);

	assert.deepEqual(chat.render(80), ["▸ 1 tool call · 500ms", "", "Reply"]);

	chat.handleMouse({ type: "click", button: "left", x: 1, y: 0, screenX: 1, screenY: 0, width: 80, height: 3 });
	const expanded = chat.render(80);
	assert.deepEqual(expanded, ["▾ 1 tool call · 500ms", "tool row", "", "▸ thinking", "", "Reply"]);

	const thinkingLine = expanded.indexOf("▸ thinking");
	const result = chat.handleMouse({
		type: "click",
		button: "left",
		x: 1,
		y: thinkingLine,
		screenX: 1,
		screenY: thinkingLine,
		width: 80,
		height: expanded.length,
	});
	assert.equal(result.handled, true);
	assert.equal(clicks(), 1);
});

test("clicks on a compact row are forwarded with local coordinates", () => {
	const assistant = assistantTool(["thinking row"]);
	const tool = toolRow(["tool row"], { clickResult: { handled: true, render: true } });
	const chat = createChat([assistant, tool]);
	install(chat);

	// Expand the group by clicking the header at line index 0.
	chat.render(80);
	chat.handleMouse({
		type: "click",
		button: "left",
		x: 2,
		y: 0,
		screenX: 2,
		screenY: 0,
		width: 80,
		height: 1,
	});

	// Expanded lines: "▾ 1 tool call", "thinking row", "tool row". Click the tool row.
	const expanded = chat.render(80);
	assert.equal(expanded.length, 3);
	const result = chat.handleMouse({
		type: "click",
		button: "left",
		x: 2,
		y: 2,
		screenX: 2,
		screenY: 2,
		width: 80,
		height: 3,
	});
	assert.equal(result.handled, true);
	assert.equal(tool.clicks.length, 1);
	assert.equal(tool.clicks[0].y, 0);
	assert.equal(tool.clicks[0].height, 1);
});

test("error counts and wall-clock running time appear in the header", () => {
	const assistant = assistantTool(["thinking row"]);
	const tool = toolRow(["tool row"], {
		result: { isError: true, durationMs: 500 },
		isPartial: true,
	});
	const chat = createChat([assistant, tool]);
	const timings = new Map([["call-1", { startedAt: 1000 }]]);
	installGrouping(chat, {
		requestRender() {},
		getTheme: () => identityTheme,
		getToolTimings: () => timings,
	});
	const lines = chat.render(80);
	const duration = Math.max(0, Date.now() - 1000);
	assert.equal(lines[0], `▸ 1 tool call · 1 error · running · ${formatElapsed(duration)}`);
});

test("render cache reuses line array until something changes", () => {
	const visible = component(["user message"]);
	const assistant = assistantTool(["thinking row"]);
	const tool = toolRow(["tool row"], { result: { isError: false, durationMs: 100 } });
	const chat = createChat([visible, assistant, tool]);
	install(chat);

	const first = chat.render(80);
	const second = chat.render(80);
	assert.equal(first, second);

	visible.lines = ["user message", "extra line"];
	const third = chat.render(80);
	assert.notEqual(first, third);
	assert.equal(third[1], "extra line");
});

test("installGrouping patches render and handleMouse, and dispose restores them", () => {
	const chat = createChat([]);
	const originalRender = chat.render;
	const originalHandleMouse = chat.handleMouse;
	const { installed } = install(chat);

	assert.notEqual(chat.render, originalRender);
	assert.notEqual(chat.handleMouse, originalHandleMouse);

	installed.dispose();
	assert.equal(chat.render, originalRender);
	assert.equal(chat.handleMouse, originalHandleMouse);
});

test("findChatContainer locates the transcript container from the TUI tree", () => {
	const container = (children: any[] = []) => ({
		children,
		addChild() {},
		removeChild() {},
		clear() {},
		render: () => [],
	});
	const header = container();
	const resources = container();
	const chat = container();
	const documentContainer = container([header, resources, chat]);
	const tui = { children: [documentContainer, container()] };
	assert.equal(findChatContainer(tui), chat);
	assert.equal(findChatContainer({}), undefined);
});

test("findChatContainer prefers the 3-child candidate that actually holds chat rows", () => {
	const container = (children: any[] = []) => ({
		children,
		addChild() {},
		removeChild() {},
		clear() {},
		render: () => [],
	});
	const decoyChat = container();
	const decoy = container([container(), container(), decoyChat]);
	const realChat = container([toolRow(["tool row"])]);
	const documentContainer = container([container(), container(), realChat]);
	const tui = { children: [decoy, documentContainer] };
	assert.equal(findChatContainer(tui), realChat);
});

test("findChatContainer falls back to the container of chat rows when no 3-child shape exists", () => {
	const container = (children: any[] = []) => ({
		children,
		addChild() {},
		removeChild() {},
		clear() {},
		render: () => [],
	});
	const chat = container([assistantTool(["thinking row"])]);
	const tui = { children: [container(), chat] };
	assert.equal(findChatContainer(tui), chat);
});
