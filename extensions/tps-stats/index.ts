import type { ExtensionAPI, ExtensionContext, MessageUpdateEvent } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "tps";
const RECENT_SAMPLE_LIMIT = 20;

interface Sample {
	output: number;
	decodeMs: number;
	ttftMs: number;
	cacheReadTokens: number;
	inputTokens: number;
}

function hasStreamContent(event: MessageUpdateEvent["assistantMessageEvent"]): boolean {
	switch (event.type) {
		case "text_delta":
		case "thinking_delta":
		case "toolcall_delta":
			return event.delta.length > 0;
		case "toolcall_start": {
			// The generated name counts, including for calls that never stream arguments.
			const block = event.partial.content[event.contentIndex];
			return block?.type === "toolCall" && block.name.length > 0;
		}
		default:
			// Text/thinking starts are markers and their live partials can already contain later deltas.
			return false;
	}
}

function isPositiveNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function tokenCount(value: unknown): number {
	return isPositiveNumber(value) ? value : 0;
}

function formatRate(rate: number): string {
	if (!Number.isFinite(rate) || rate <= 0) return "0";
	return rate >= 10 ? String(Math.round(rate)) : rate.toFixed(1);
}

function formatSeconds(ms: number): string {
	const seconds = ms / 1000;
	return seconds >= 10 ? String(Math.round(seconds)) : Math.max(0.1, seconds).toFixed(1);
}

export default function (pi: ExtensionAPI) {
	// Both averages use the same recent responses. TPS divides total tokens by total decode time.
	const recentSamples: Sample[] = [];

	/** The assistant response currently streaming, keyed by the provider-reported request start. */
	let current: { requestStartedAt: number; ttftMs?: number } | undefined;

	const reset = () => {
		recentSamples.length = 0;
		current = undefined;
	};

	const statusText = (): string | undefined => {
		if (recentSamples.length === 0) return undefined;
		let outputTokens = 0;
		let decodeMs = 0;
		let ttftMs = 0;
		let cacheReadTokens = 0;
		let inputTokens = 0;
		for (const sample of recentSamples) {
			outputTokens += sample.output;
			decodeMs += sample.decodeMs;
			ttftMs += sample.ttftMs;
			cacheReadTokens += sample.cacheReadTokens;
			inputTokens += sample.inputTokens;
		}
		const status = `${formatRate((outputTokens / decodeMs) * 1000)}t/s ${formatSeconds(ttftMs / recentSamples.length)}s`;
		if (inputTokens === 0) return status;
		return `${status} ${Math.round((cacheReadTokens / inputTokens) * 100)}%`;
	};

	const publish = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, statusText());
	};

	const resetAndPublish = (ctx: ExtensionContext) => {
		reset();
		publish(ctx);
	};

	pi.on("session_start", (_event, ctx) => {
		reset();
		publish(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		reset();
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	pi.on("model_select", (event, ctx) => {
		const previous = event.previousModel;
		if (previous?.provider === event.model.provider && previous?.id === event.model.id) return;
		resetAndPublish(ctx);
	});

	pi.on("session_compact", (_event, ctx) => resetAndPublish(ctx));
	pi.on("session_tree", (_event, ctx) => resetAndPublish(ctx));

	pi.on("message_start", (event) => {
		// `timestamp` is set by the provider just before it sends the request, so it excludes pi's local
		// preparation and measures request to first output. Only assistant messages carry a stream.
		if (event.message.role !== "assistant") return;
		current = { requestStartedAt: event.message.timestamp };
	});

	pi.on("message_update", (event) => {
		const entry = current;
		if (!entry || entry.ttftMs !== undefined) return;
		if (event.message.role !== "assistant" || entry.requestStartedAt !== event.message.timestamp) return;
		if (!hasStreamContent(event.assistantMessageEvent)) return;
		entry.ttftMs = Date.now() - entry.requestStartedAt;
	});

	pi.on("message_end", (event, ctx) => {
		// Observation only: never return a replacement message.
		if (event.message.role !== "assistant") return;
		const message = event.message;
		const entry = current?.requestStartedAt === message.timestamp ? current : undefined;
		if (entry) current = undefined;
		if (message.stopReason === "aborted" || message.stopReason === "error") return;
		const usage = message.usage;
		const output = usage?.output;
		// `durationMs` is a monotonic request-to-done measurement that only the streaming providers set.
		const totalMs = message.durationMs;
		if (!isPositiveNumber(output) || !isPositiveNumber(totalMs)) return;
		const measuredTtft = entry?.ttftMs;
		if (!isPositiveNumber(measuredTtft) || measuredTtft >= totalMs) return;
		const cacheReadTokens = tokenCount(usage?.cacheRead);
		const inputTokens = tokenCount(usage?.input) + cacheReadTokens + tokenCount(usage?.cacheWrite);
		recentSamples.push({ output, decodeMs: totalMs - measuredTtft, ttftMs: measuredTtft, cacheReadTokens, inputTokens });
		if (recentSamples.length > RECENT_SAMPLE_LIMIT) recentSamples.shift();
		publish(ctx);
	});
}
