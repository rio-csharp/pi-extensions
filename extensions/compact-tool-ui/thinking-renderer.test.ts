import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { HIDDEN_THINKING_LABEL, registerThinkingRenderer } from "./thinking-renderer.ts";

type MarkdownTransformer = (
	markdown: string,
	context: {
		messageType: string;
		isStreaming: boolean;
		availableWidth: number;
	},
) => string;

function getTransformer(): MarkdownTransformer {
	let transformer: MarkdownTransformer | undefined;
	let hiddenLabel: string | undefined;
	const pi = {
		registerMarkdownTransformer(value: MarkdownTransformer) {
			transformer = value;
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => void) {
			if (event === "session_start") handler({}, { mode: "tui", ui: { setHiddenThinkingLabel: (label: string) => (hiddenLabel = label) } });
		},
	} as unknown as ExtensionAPI;

	registerThinkingRenderer(pi);
	assert(transformer, "thinking renderer did not register a transformer");
	assert.equal(hiddenLabel, HIDDEN_THINKING_LABEL);
	return transformer;
}

test("keeps only the latest thinking line while streaming", () => {
	const transform = getTransformer();
	assert.equal(
		transform("first thought\n\nsecond thought\nthird thought", {
			messageType: "assistant-thinking",
			isStreaming: true,
			availableWidth: 80,
		}),
		"third thought",
	);
});

test("returns the full thinking after streaming ends", () => {
	const transform = getTransformer();
	assert.equal(
		transform("first thought\nsecond thought", {
			messageType: "assistant-thinking",
			isStreaming: false,
			availableWidth: 80,
		}),
		"first thought\nsecond thought",
	);
});

test("leaves non-thinking Markdown unchanged", () => {
	const transform = getTransformer();
	assert.equal(
		transform("first\nsecond", {
			messageType: "assistant",
			isStreaming: true,
			availableWidth: 80,
		}),
		"first\nsecond",
	);
});

test("truncates the latest thinking line to the available width", () => {
	const transform = getTransformer();
	const result = transform("alpha beta gamma", {
		messageType: "assistant-thinking",
		isStreaming: true,
		availableWidth: 5,
	});
	assert(visibleWidth(result) <= 5);
	assert(result.includes("…"));
});
