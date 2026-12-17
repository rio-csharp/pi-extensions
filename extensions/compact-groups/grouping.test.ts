import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	assistantShowsMessage,
	buildBlocks,
	formatElapsed,
	formatGroupSummary,
	groupKey,
	isGroupable,
	summarizeGroup,
	type ToolTiming,
} from "./grouping.ts";

const identityTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function toolRow(overrides: Record<string, any> = {}): any {
	return {
		toolName: "bash",
		toolCallId: "call-1",
		updateResult() {},
		setExpanded() {},
		...overrides,
	};
}

function spacer(): any {
	return { lines: 1, setLines() {}, render: () => [""] };
}

function thinkingRegion(): any {
	const inner = { render: () => ["▸ thinking"], handleMouse: () => undefined };
	return {
		child: inner,
		onMouse: () => ({ handled: true }),
		render() {
			return inner.render();
		},
		handleMouse() {
			return inner.handleMouse() ?? this.onMouse();
		},
	};
}

function assistantReplyWithThinking(): any {
	return {
		...assistantRow({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "hmm" },
				{ type: "text", text: "Reply" },
			],
			stopReason: "stop",
		}),
		contentContainer: {
			children: [spacer(), thinkingRegion(), spacer(), { render: () => ["Reply"] }],
		},
		render: () => ["", "▸ thinking", "", "Reply"],
	};
}

function assistantRow(message: any, overrides: Record<string, any> = {}): any {
	return {
		updateContent() {},
		setHideThinkingBlock() {},
		setHiddenThinkingLabel() {},
		lastMessage: message,
		...overrides,
	};
}

const assistantTextMessage = (text: string) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	stopReason: "stop",
});

const assistantToolMessage = (thinking = "hmm") => ({
	role: "assistant",
	content: [
		{ type: "thinking", thinking },
		{ type: "toolCall", id: "call-1", name: "bash", arguments: {} },
	],
	stopReason: "toolUse",
});

test("detects tool rows and assistant messages by shape", () => {
	assert.equal(isGroupable(toolRow()), true);
	assert.equal(isGroupable({ toolName: "bash" }), false);
	assert.equal(isGroupable(assistantRow(assistantToolMessage())), true);
	assert.equal(isGroupable(assistantRow(assistantTextMessage("done"))), false);
	assert.equal(isGroupable({ foo: "bar" }), false);
});

test("assistant message without visible text groups thinking, with text stays a message", () => {
	assert.equal(assistantShowsMessage(assistantRow(assistantToolMessage())), false);
	assert.equal(assistantShowsMessage(assistantRow(assistantTextMessage("Reply"))), true);
	assert.equal(assistantShowsMessage(assistantRow(assistantTextMessage("   "))), false);
	assert.equal(assistantShowsMessage(assistantRow({ content: [], stopReason: "error" })), true);
	assert.equal(assistantShowsMessage(assistantRow({ content: [], stopReason: "aborted" })), true);
	assert.equal(assistantShowsMessage(assistantRow(undefined)), false);
});

test("builds one group for consecutive tool and thinking components, split by messages", () => {
	const a1 = assistantRow(assistantToolMessage());
	const t1 = toolRow({ toolCallId: "c1" });
	const t2 = toolRow({ toolCallId: "c2" });
	const a2 = assistantRow(assistantTextMessage("Visible reply"));
	const a3 = assistantRow(assistantToolMessage());
	const t3 = toolRow({ toolCallId: "c3" });
	const blocks = buildBlocks([{ kind: "user" }, a1, t1, t2, a2, a3, t3]);

	assert.equal(blocks.length, 4);
	assert.equal(blocks[0].kind, "boundary");
	const group = blocks[1];
	assert.equal(group.kind, "group");
	if (group.kind === "group") {
		assert.equal(group.key, "tool:c1");
		assert.deepEqual(group.items, [a1, t1, t2]);
	}
	assert.equal(blocks[2].kind, "boundary");
	if (blocks[2].kind === "boundary") assert.equal(blocks[2].child, a2);
	const group2 = blocks[3];
	assert.equal(group2.kind, "group");
	if (group2.kind === "group") assert.deepEqual(group2.items, [a3, t3]);
});

test("keeps the group key stable when a leading thinking message stops being groupable", () => {
	const assistant = assistantRow(assistantToolMessage());
	const tool = toolRow({ toolCallId: "c1" });
	const withThinking = buildBlocks([assistant, tool])[0];
	const textOnly = buildBlocks([assistantRow(assistantTextMessage("Reply")), tool]);
	const toolGroup = textOnly[textOnly.length - 1];

	assert.equal(withThinking.kind, "group");
	assert.equal(toolGroup.kind, "group");
	if (withThinking.kind === "group" && toolGroup.kind === "group") {
		assert.equal(withThinking.key, toolGroup.key);
	}
});

test("summarizes counts, errors, duration, and running state", () => {
	const items = [
		assistantRow(assistantToolMessage("think")),
		toolRow({ toolCallId: "a", result: { isError: false, durationMs: 250 }, isPartial: false }),
		toolRow({ toolCallId: "b", result: { isError: true, durationMs: 750 }, isPartial: false }),
	];
	const summary = summarizeGroup(items);
	assert.equal(summary.toolCalls, 2);
	assert.equal(summary.errors, 1);
	assert.equal(summary.durationMs, 1000);
	assert.equal(summary.hasThinking, true);
	assert.equal(summary.running, false);

	const running = summarizeGroup([toolRow({ isPartial: true })]);
	assert.equal(running.running, true);
	assert.equal(running.toolCalls, 1);
});

test("uses wall-clock time for parallel tools and now for running tools", () => {
	const timings = new Map<string, ToolTiming>([
		["a", { startedAt: 1000, endedAt: 1600 }],
		["b", { startedAt: 1200, endedAt: 2000 }],
	]);
	const items = [
		toolRow({ toolCallId: "a", result: { isError: false, durationMs: 600 } }),
		toolRow({ toolCallId: "b", result: { isError: false, durationMs: 800 } }),
	];
	const summary = summarizeGroup(items, { timings, now: 9000 });
	assert.equal(summary.durationMs, 1000);

	const runningTimings = new Map<string, ToolTiming>([["a", { startedAt: 1000 }]]);
	const running = summarizeGroup([toolRow({ toolCallId: "a", isPartial: true })], {
		timings: runningTimings,
		now: 1750,
	});
	assert.equal(running.running, true);
	assert.equal(running.durationMs, 750);
});

test("groupKey falls back to the first item without tools", () => {
	const assistant = assistantRow(assistantToolMessage());
	assert.equal(groupKey([assistant]), assistant);
});

test("splits a visible reply with thinking so the thinking joins the group", () => {
	const tool = toolRow({ toolCallId: "c1" });
	const reply = assistantReplyWithThinking();
	const blocks = buildBlocks([tool, reply]);

	assert.equal(blocks.length, 2);
	assert.equal(blocks[0].kind, "group");
	if (blocks[0].kind === "group") {
		assert.equal(blocks[0].items[0], tool);
		assert.equal(blocks[0].items[1].partKind, "thinking");
		assert.equal(summarizeGroup(blocks[0].items).hasThinking, true);
	}
	assert.equal(blocks[1].kind, "boundary");
	if (blocks[1].kind === "boundary") assert.equal(blocks[1].child.partKind, "text");
});

test("keeps a reply with thinking intact when its content children cannot be split", () => {
	const reply = assistantRow({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "Reply" },
		],
		stopReason: "stop",
	});
	const blocks = buildBlocks([reply]);
	assert.equal(blocks.length, 1);
	assert.equal(blocks[0].kind, "boundary");
	if (blocks[0].kind === "boundary") assert.equal(blocks[0].child, reply);
});

test("formats the collapsed and expanded group header", () => {
	const summary = { toolCalls: 8, errors: 2, durationMs: 4200, hasThinking: true, running: false };
	assert.equal(formatGroupSummary(summary, identityTheme, false), "▸ 8 tool calls · 2 errors · 4.2s");
	assert.equal(formatGroupSummary(summary, identityTheme, true), "▾ 8 tool calls · 2 errors · 4.2s");

	const single = { toolCalls: 1, errors: 0, durationMs: 300, hasThinking: false, running: false };
	assert.equal(formatGroupSummary(single, identityTheme, false), "▸ 1 tool call · 300ms");

	const thinkingOnly = { toolCalls: 0, errors: 0, durationMs: 0, hasThinking: true, running: true };
	assert.equal(formatGroupSummary(thinkingOnly, identityTheme, false), "▸ thinking · running");

	assert.equal(formatElapsed(999), "999ms");
	assert.equal(formatElapsed(1000), "1.0s");
	assert.equal(formatElapsed(4230), "4.2s");
});
