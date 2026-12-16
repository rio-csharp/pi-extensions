import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { formatBackgroundTaskInvocation, registerCompactBackgroundTasks } from "./background-tasks.ts";
import { CompactInvocationComponent, type CompactRenderState } from "./compact-tool-renderer.ts";

const identityTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

test("formats background task tool invocations", () => {
	assert.equal(
		formatBackgroundTaskInvocation("task_start", { command: "npm run dev", title: "dev server" }, identityTheme),
		"dev server · npm run dev",
	);
	assert.equal(formatBackgroundTaskInvocation("task_start", {}, identityTheme), "...");
	assert.equal(formatBackgroundTaskInvocation("task_status", {}, identityTheme), "list");
	assert.equal(formatBackgroundTaskInvocation("task_status", { id: "bf8b7a9e" }, identityTheme), "id=bf8b7a9e");
	assert.equal(formatBackgroundTaskInvocation("task_log", { id: "bf8b7a9e", lines: 100 }, identityTheme), "bf8b7a9e · 100 lines");
	assert.equal(formatBackgroundTaskInvocation("task_log", { id: "bf8b7a9e" }, identityTheme), "bf8b7a9e");
	assert.equal(formatBackgroundTaskInvocation("task_stop", { id: "bf8b7a9e" }, identityTheme), "bf8b7a9e");
});

type Renderers = {
	renderShell?: "default" | "self";
	renderCall?: (args: Record<string, unknown>, theme: Theme, context: any) => any;
	renderResult?: (...args: any[]) => any;
};

function registerResolver() {
	let resolver: ((toolName: string, next: () => Renderers | undefined) => Renderers | undefined) | undefined;
	const pi = {
		registerToolRenderer(value: typeof resolver) {
			resolver = value;
		},
		on() {},
	} as unknown as ExtensionAPI;
	registerCompactBackgroundTasks(pi);
	assert(resolver);
	return resolver;
}

function renderContext(options: { expanded: boolean; lastComponent?: unknown; args?: Record<string, unknown> }): any {
	return {
		args: options.args ?? {},
		toolCallId: "call",
		invalidate() {},
		lastComponent: options.lastComponent,
		state: {} as CompactRenderState,
		cwd: process.cwd(),
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: options.expanded,
		showImages: false,
		isError: false,
	};
}

test("leaves other tools' renderers untouched", () => {
	const resolve = registerResolver();
	const base: Renderers = { renderCall: () => ({ render: () => ["x"] }) };
	assert.equal(resolve("read", () => base), base);
	assert.equal(resolve("subagent", () => base), base);
});

test("compacts all four task tools and expands to their text output", () => {
	const resolve = registerResolver();

	for (const name of ["task_start", "task_status", "task_log", "task_stop"] as const) {
		const renderers = resolve(name, () => undefined);
		assert.ok(renderers?.renderCall, `${name} has a compact renderer`);
		assert.equal(renderers.renderShell, "self");

		const args = name === "task_start" ? { command: "npm run dev", title: "dev" } : { id: "bf8b7a9e" };
		const collapsed = renderers.renderCall(args, identityTheme, renderContext({ expanded: false, args }));
		assert.ok(collapsed instanceof CompactInvocationComponent, `${name} renders a compact row`);

		const expandedCall = renderers.renderCall(args, identityTheme, renderContext({ expanded: true, args, lastComponent: collapsed }));
		const callLines = expandedCall.render(200);
		assert.ok(callLines[0].includes("▾"), `${name} expanded header loses affordance`);
		assert.ok(callLines.some((line: string) => line.includes("dev · npm run dev") || line.includes("id: bf8b7a9e")), `${name} expanded call shows details`);

		assert.ok(renderers.renderResult, `${name} has an expanded result renderer`);
		const expandedResult = renderers.renderResult(
			{ content: [{ type: "text", text: `${name} result body` }] },
			{ expanded: true, isPartial: false },
			identityTheme,
			renderContext({ expanded: true, args }),
		);
		const resultLines = expandedResult.render(200);
		assert.ok(resultLines.some((line: string) => line.includes(`${name} result body`)), `${name} expanded result shows text`);
	}
});
