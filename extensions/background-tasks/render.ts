import type { MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { formatElapsed } from "./format.ts";
import { clipTail, oneLine } from "./text.ts";
import type { TaskDetails } from "./types.ts";

const MAX_NAME_CHARS = 60;

function visualFor(status: TaskDetails["status"]): {
	label: string;
	icon: string;
	color: "success" | "error" | "warning" | "accent";
} {
	switch (status) {
		case "completed":
			return { label: "completed", icon: "✓", color: "success" };
		case "failed":
		case "lost":
			return { label: status, icon: "✗", color: "error" };
		case "canceled":
			return { label: "canceled", icon: "○", color: "warning" };
		case "running":
		default:
			return { label: "running", icon: "↗", color: "accent" };
	}
}

function formatClock(timestamp: number): string {
	return new Date(timestamp).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	});
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
		.filter(Boolean)
		.join("\n");
}

/** Compact timeline row for the `background-task` completion message. Expand to see the full text. */
export function renderBackgroundTaskMessage(
	message: { content: unknown; details?: unknown },
	options: MessageRenderOptions,
	theme: Theme,
): Text {
	const raw = contentText(message.content);
	const details = message.details as Partial<TaskDetails> | undefined;
	if (!details?.id || !details.status) return new Text(raw, options.outputPad, 0);

	const finishedAt = details.finishedAt ?? Date.now();
	const startedAt = details.startedAt ?? finishedAt;
	const visual = visualFor(details.status);
	const timestamp = theme.fg("dim", `[${formatClock(finishedAt)}]`);
	const label = theme.fg("toolTitle", theme.bold(`background task ${visual.label}`));
	const name = clipTail(oneLine(details.title || details.command || ""), MAX_NAME_CHARS).text;
	const parts = [name, details.id, formatElapsed(Math.max(0, finishedAt - startedAt))];
	if (details.exitCode !== undefined && details.status !== "completed") parts.push(`exit ${details.exitCode}`);
	const summary = parts.filter(Boolean).join(" · ");

	let text = `${timestamp} ${theme.fg(visual.color, visual.icon)} ${label} · ${summary}`;
	if (raw.trim().length > 0) {
		if (options.expanded) text += `\n${theme.fg("dim", raw)}`;
		else text += ` ${theme.fg("dim", `(${options.keyHint("app.tools.expand", "to expand")})`)}`;
	}
	return new Text(text, options.outputPad, 0);
}
