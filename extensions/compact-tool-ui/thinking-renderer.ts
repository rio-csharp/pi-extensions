import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** Matches the tool rows, so a collapsed thinking run reads like any other collapsible row. */
export const HIDDEN_THINKING_LABEL = "▸ thinking";

function latestThinkingLine(markdown: string, availableWidth: number): string {
	let end = markdown.length;
	let latest = "";
	while (end > 0) {
		let start = end;
		while (start > 0) {
			const code = markdown.charCodeAt(start - 1);
			if (code === 10 || code === 13) break;
			start--;
		}
		latest = markdown.slice(start, end).trim();
		if (latest) break;
		end = start;
		while (end > 0) {
			const code = markdown.charCodeAt(end - 1);
			if (code !== 10 && code !== 13) break;
			end--;
		}
	}
	return truncateToWidth(latest, Math.max(1, availableWidth), "…");
}

export function registerThinkingRenderer(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui") ctx.ui.setHiddenThinkingLabel(HIDDEN_THINKING_LABEL);
	});

	pi.registerMarkdownTransformer((markdown, context) => {
		if (context.messageType !== "assistant-thinking") return markdown;
		// Only roll while streaming. Once the message is complete, the visible Markdown is
		// either pi's expanded view or an expanded hidden block, so it must show everything.
		if (!context.isStreaming) return markdown;

		return latestThinkingLine(markdown, context.availableWidth);
	});
}
