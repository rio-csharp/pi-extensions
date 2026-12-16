import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { getTextResult } from "./built-in-tools.ts";
import {
	createCompactRenderer,
	type CompactRenderer,
	type ExpandedRenderers,
} from "./compact-tool-renderer.ts";

const TASK_TOOLS = ["task_start", "task_status", "task_log", "task_stop"] as const;
type TaskToolName = (typeof TASK_TOOLS)[number];

export function formatBackgroundTaskInvocation(name: TaskToolName, args: Record<string, any>, theme: Theme): string {
	const title = typeof args.title === "string" && args.title.trim() ? `${args.title.trim()} · ` : "";
	switch (name) {
		case "task_start": {
			const command = typeof args.command === "string" && args.command.length > 0 ? args.command : "...";
			return `${title}${command}`;
		}
		case "task_status":
			return args.id ? `id=${args.id}` : "list";
		case "task_log": {
			const id = String(args.id ?? "");
			return args.lines !== undefined ? `${id}${theme.fg("dim", ` · ${args.lines} lines`)}` : id;
		}
		case "task_stop":
			return String(args.id ?? "");
	}
}

/** Expanded view for task tools, which have no custom tool renderers of their own. */
const FALLBACK_EXPANDED: ExpandedRenderers = {
	renderCall(args, theme) {
		const lines: string[] = [];
		if (typeof args.title === "string" && args.title.trim()) {
			lines.push(theme.fg("dim", `title: ${args.title.trim()}`));
		}
		if (typeof args.command === "string") lines.push(args.command);
		const meta: string[] = [];
		if (typeof args.cwd === "string" && args.cwd.trim()) meta.push(`cwd: ${args.cwd.trim()}`);
		if (args.id !== undefined) meta.push(`id: ${args.id}`);
		if (args.lines !== undefined) meta.push(`lines: ${args.lines}`);
		if (meta.length > 0) lines.push(theme.fg("dim", meta.join(" · ")));
		return new Text(lines.join("\n"), 0, 0);
	},
	renderResult(result) {
		return new Text(getTextResult(result), 0, 0);
	},
};

export function registerCompactBackgroundTasks(pi: ExtensionAPI): void {
	const renderers = new Map<TaskToolName, CompactRenderer>();
	const bases = new Map<TaskToolName, ExpandedRenderers>();

	for (const name of TASK_TOOLS) {
		renderers.set(
			name,
			createCompactRenderer(
				name,
				(args, theme) => formatBackgroundTaskInvocation(name, args, theme),
				{ expanded: () => bases.get(name) ?? FALLBACK_EXPANDED },
			),
		);
	}

	pi.registerToolRenderer((toolName, next) => {
		const name = toolName as TaskToolName;
		const renderer = renderers.get(name);
		if (!renderer) return next();
		const base = next();
		bases.set(
			name,
			base?.renderCall || base?.renderResult
				? {
					renderCall: base.renderCall as ExpandedRenderers["renderCall"],
					renderResult: base.renderResult as ExpandedRenderers["renderResult"],
				}
				: FALLBACK_EXPANDED,
		);
		return {
			renderShell: renderer.renderShell,
			renderCall: renderer.renderCall as never,
			renderResult: renderer.renderResult as never,
		};
	});

	pi.on("session_shutdown", () => {
		for (const renderer of renderers.values()) renderer.dispose();
	});
}
