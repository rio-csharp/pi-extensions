import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import compactGroups from "./index.ts";

const identityTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

type Handler = (event: any, ctx: ExtensionContext) => void;

function makeContainer(children: any[] = []): any {
	return {
		children,
		addChild(child: any) {
			this.children.push(child);
		},
		removeChild(child: any) {
			const index = this.children.indexOf(child);
			if (index >= 0) this.children.splice(index, 1);
		},
		clear() {
			this.children = [];
		},
		render: () => [],
		handleMouse: () => undefined,
	};
}

function createHarness() {
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(event: string, handler: Handler) {
			const registered = handlers.get(event) ?? [];
			registered.push(handler);
			handlers.set(event, registered);
		},
	} as unknown as ExtensionAPI;

	compactGroups(pi);

	let widgetFactory: any;
	let widgetComponent: any;
	let placement: string | undefined;
	const ui = {
		theme: identityTheme,
		setWidget(_key: string, factory: any, options?: { placement?: string }) {
			widgetFactory = factory;
			placement = options?.placement;
		},
	};
	const ctx = { mode: "tui", ui } as unknown as ExtensionContext;

	return {
		emit(event: string, payload: Record<string, unknown> = {}) {
			for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
		},
		mount(tui: any) {
			assert(widgetFactory, "session_start did not register a widget");
			widgetComponent = widgetFactory(tui, identityTheme);
			return widgetComponent;
		},
		placement: () => placement,
		widget: () => widgetComponent,
	};
}

function createTui() {
	const header = makeContainer();
	const resources = makeContainer();
	const chat = makeContainer();
	const documentContainer = makeContainer([header, resources, chat]);
	const tui = {
		children: [documentContainer],
		requestRender() {},
	};
	return { tui, chat };
}

test("session_start installs grouping on the transcript container via a zero-height widget", () => {
	const harness = createHarness();
	const { tui, chat } = createTui();
	const originalRender = chat.render;
	const originalHandleMouse = chat.handleMouse;

	harness.emit("session_start");
	assert.equal(harness.placement(), "belowEditor");
	const widget = harness.mount(tui);
	assert.deepEqual(widget.render(), []);
	assert.notEqual(chat.render, originalRender);
	assert.notEqual(chat.handleMouse, originalHandleMouse);

	// A real-looking group renders through the patched container.
	const assistant = {
		updateContent() {},
		setHideThinkingBlock() {},
		setHiddenThinkingLabel() {},
		lastMessage: {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
			stopReason: "toolUse",
		},
		render: () => ["thinking"],
	};
	const tool = {
		toolName: "bash",
		toolCallId: "c1",
		updateResult() {},
		setExpanded() {},
		result: { isError: false, durationMs: 200 },
		isPartial: false,
		render: () => ["tool"],
	};
	chat.children.push(assistant, tool);
	assert.deepEqual(chat.render(80), ["▸ 1 tool call · 200ms"]);

	widget.dispose();
	assert.equal(chat.render, originalRender);
	assert.equal(chat.handleMouse, originalHandleMouse);
});

test("session_start does nothing outside the TUI mode", () => {
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(event: string, handler: Handler) {
			const registered = handlers.get(event) ?? [];
			registered.push(handler);
			handlers.set(event, registered);
		},
	} as unknown as ExtensionAPI;
	compactGroups(pi);

	let widgetSetterCalls = 0;
	const ctx = {
		mode: "print",
		ui: {
			theme: identityTheme,
			setWidget() {
				widgetSetterCalls++;
			},
		},
	} as unknown as ExtensionContext;
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	assert.equal(widgetSetterCalls, 0);
});

test("session_shutdown restores the transcript container", () => {
	const harness = createHarness();
	const { tui, chat } = createTui();
	const originalRender = chat.render;

	harness.emit("session_start");
	harness.mount(tui);
	assert.notEqual(chat.render, originalRender);

	harness.emit("session_shutdown");
	assert.equal(chat.render, originalRender);
});

test("ticks the renderer only while a group is running", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const harness = createHarness();
	const chat = makeContainer();
	let renders = 0;
	const tui = {
		children: [makeContainer([makeContainer(), makeContainer(), chat])],
		requestRender() {
			renders++;
		},
	};
	const tool = {
		toolName: "bash",
		toolCallId: "c1",
		updateResult() {},
		setExpanded() {},
		isPartial: true,
		render: () => ["tool row"],
	};

	harness.emit("session_start");
	const widget = harness.mount(tui);
	chat.children.push(tool);

	chat.render(80);
	const beforeTicks = renders;
	t.mock.timers.tick(100);
	assert.equal(renders, beforeTicks + 1);

	tool.isPartial = false;
	chat.render(80);
	const afterStop = renders;
	t.mock.timers.tick(500);
	assert.equal(renders, afterStop);
	widget.dispose();
});
