import { statSync } from "node:fs";
import * as path from "node:path";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatBytes, formatElapsed, formatFinishedNotice, formatTaskDetail, formatTaskLine } from "./format.ts";
import { TaskManager } from "./manager.ts";
import { renderBackgroundTaskMessage } from "./render.ts";
import { clipTail, oneLine } from "./text.ts";
import type { TaskMeta } from "./types.ts";

// Footer rows use the "footer-row-" key convention so the active footer gives each
// running task its own line and scrolls only the title.
const ROW_PREFIX = "footer-row-background-task-";
const ROW_SUMMARY = `${ROW_PREFIX}summary`;
const MAX_STATUS_ROWS = 5;
const STATUS_TICK_MS = 1000;
// Zero width, not stripped by sanitizers: the footer scrolls only the text between markers.
const SCROLL_MARKER = "\u200B";
const LOG_DEFAULT_LINES = 100;
const LOG_MAX_LINES = 2000;
const LOG_MAX_CHARS = 32_000;
const STATUS_TAIL_LINES = 20;
const NOTICE_TAIL_LINES = 20;
const NOTICE_MAX_CHARS = 4_000;

function unknownTask(id: string): Error {
	return new Error(`Unknown task ${id}. Only tasks in this session are available.`);
}

function notifyFinished(
	pi: ExtensionAPI,
	ctx: ExtensionContext | undefined,
	manager: TaskManager,
	meta: TaskMeta,
): void {
	const tail = manager.tail(meta, NOTICE_TAIL_LINES);
	const content = formatFinishedNotice(meta, clipTail(tail.text, NOTICE_MAX_CHARS).text);
	if (ctx?.hasUI) {
		ctx.ui.notify(
			`Background task ${meta.id} ${meta.status}.`,
			meta.status === "completed" ? "info" : "warning",
		);
	}
	pi.sendMessage(
		{
			customType: "background-task",
			content,
			display: true,
			details: manager.detailsOf(meta),
		},
		{ deliverAs: "steer", triggerTurn: true },
	);
}

export default function (pi: ExtensionAPI) {
	let currentCtx: ExtensionContext | undefined;
	let publishedKeys = new Set<string>();
	let footerTimer: ReturnType<typeof setInterval> | undefined;

	const stopFooterTimer = (): void => {
		if (footerTimer) {
			clearInterval(footerTimer);
			footerTimer = undefined;
		}
	};

	const publishFooter = (): void => {
		const ctx = currentCtx;
		if (!ctx?.hasUI) return;
		const theme = ctx.ui.theme;
		const running = manager.runningTasks();
		const visibleCount = running.length <= MAX_STATUS_ROWS ? running.length : MAX_STATUS_ROWS - 1;
		const visible = running.slice(0, visibleCount);
		const hidden = running.length - visible.length;
		const desired = new Set<string>();
		const now = Date.now();
		for (const [index, meta] of visible.entries()) {
			const key = `${ROW_PREFIX}${meta.id}`;
			desired.add(key);
			const head = clipTail(oneLine(meta.title || meta.command), 60).text;
			const tail = `${meta.id} · ${formatElapsed(now - meta.startedAt)}`;
			ctx.ui.setStatus(key, theme.fg("accent", `${index + 1}: ${SCROLL_MARKER}${head}${SCROLL_MARKER} · ${tail}`));
		}
		if (hidden > 0) {
			desired.add(ROW_SUMMARY);
			ctx.ui.setStatus(ROW_SUMMARY, theme.fg("dim", `… ${hidden} more task${hidden === 1 ? "" : "s"} running`));
		}
		for (const key of publishedKeys) {
			if (!desired.has(key)) ctx.ui.setStatus(key, undefined);
		}
		publishedKeys = desired;
	};

	const syncFooter = (): void => {
		publishFooter();
		if (manager.runningCount() > 0) {
			if (!footerTimer) {
				footerTimer = setInterval(publishFooter, STATUS_TICK_MS);
				footerTimer.unref?.();
			}
		} else {
			stopFooterTimer();
		}
	};

	const manager = new TaskManager({
		onFinish: (meta) => notifyFinished(pi, currentCtx, manager, meta),
		onChange: syncFooter,
	});

	const requireTask = (id: string | undefined): TaskMeta => {
		const meta = manager.get(id?.trim() ?? "");
		if (!meta) throw unknownTask(id ?? "");
		return meta;
	};

	pi.registerMessageRenderer("background-task", renderBackgroundTaskMessage);

	pi.on("session_start", (_event, ctx) => {
		currentCtx = ctx;
		manager.attach(ctx.sessionManager.getSessionId());
		syncFooter();
	});

	pi.on("session_shutdown", async (event, ctx) => {
		await manager.shutdown(event.reason);
		stopFooterTimer();
		if (ctx.hasUI) {
			for (const key of publishedKeys) ctx.ui.setStatus(key, undefined);
		}
		publishedKeys.clear();
		currentCtx = undefined;
	});

	pi.registerTool(defineTool({
		name: "task_start",
		label: "Start Background Task",
		description:
			"Start a shell command in the background (for example a dev server, build, or download) and return a task id at once. The agent keeps working. Output is appended to a log file under ~/.pi/cache/tasks/<id>/output.log. Tasks survive /reload and are canceled on /new or exit.",
		promptSnippet: "Start a long-running background command and continue working",
		promptGuidelines: [
			"Use task_start for servers, downloads, and long builds (for example `npm run dev` or `dotnet run`) that should not block the response.",
			"task_start returns a task id, not the result. Continue with other work or finish the response; do not poll in a loop, and do not sleep or loop to wait for the task (for example, do not run `sleep` or loop over the log in another command).",
			"A one-time completion notice is sent automatically when the task ends (completed, failed, or lost). Wait for that notice before starting steps that depend on the result; it carries the exit status and the last 20 log lines.",
			"If you must check before the notice arrives, call task_status once. Use task_log to read only the log tail; the log file itself has no size limit.",
		],
		parameters: Type.Object({
			command: Type.String({
				minLength: 1,
				maxLength: 32_000,
				description: "Shell command to run in the background.",
			}),
			cwd: Type.Optional(
				Type.String({
					description: "Working directory, relative to the current directory. Defaults to the current directory.",
				}),
			),
			title: Type.Optional(
				Type.String({ maxLength: 160, description: "Short label shown in task lists." }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) throw new Error("task_start aborted");
			const command = params.command.trim();
			if (!command) throw new Error("task_start requires a non-empty command.");
			const cwd = path.resolve(ctx.cwd, params.cwd?.trim() || ".");
			let isDir = false;
			try {
				isDir = statSync(cwd).isDirectory();
			} catch {
				// Missing directory.
			}
			if (!isDir) throw new Error(`Working directory does not exist: ${cwd}`);
			const meta = await manager.create({
				command,
				cwd,
				title: params.title?.trim() || undefined,
				sessionId: ctx.sessionManager.getSessionId(),
			});
			const details = manager.detailsOf(meta);
			return {
				content: [{
					type: "text",
					text: [
						`Started background task ${meta.id} (pid ${meta.pid}).`,
						`Command: ${oneLine(meta.command)}`,
						`Log: ${details.logPath}`,
						"A completion notice will arrive when this task ends. Do not poll the log, sleep, or loop to wait for it; continue with other work or end the turn. Use task_status, task_log, or task_stop with this id if needed.",
					].join("\n"),
				}],
				details,
			};
		},
	}));

	pi.registerTool(defineTool({
		name: "task_status",
		label: "Background Task Status",
		description:
			"Show one background task or list all tasks in this session. Does not wait. With an id, includes status, exit code, log path, and the last 20 log lines; use task_log for more output.",
		promptSnippet: "Check a background task or list background tasks",
		parameters: Type.Object({
			id: Type.Optional(
				Type.String({ description: "Task id from task_start. Omit to list all tasks in this session." }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			if (signal?.aborted) throw new Error("task_status aborted");
			const id = params.id?.trim();
			if (id) {
				const meta = requireTask(id);
				const tail = manager.tail(meta, STATUS_TAIL_LINES);
				return {
					content: [{ type: "text", text: formatTaskDetail(meta, tail) }],
					details: manager.detailsOf(meta),
				};
			}
			const metas = manager.list();
			if (metas.length === 0) {
				return {
					content: [{ type: "text", text: "No background tasks in this session." }],
					details: { tasks: [] },
				};
			}
			const now = Date.now();
			return {
				content: [{ type: "text", text: metas.map((meta) => formatTaskLine(meta, now)).join("\n") }],
				details: { tasks: metas.map((meta) => manager.detailsOf(meta)) },
			};
		},
	}));

	pi.registerTool(defineTool({
		name: "task_log",
		label: "Background Task Log",
		description: `Read the last lines of a background task's log. The log file has no size limit; this tool returns at most ${LOG_MAX_LINES} lines and ${LOG_MAX_CHARS / 1000}k characters from the end. Use the read tool on the log path for older output.`,
		promptSnippet: "Read the tail of a background task log",
		parameters: Type.Object({
			id: Type.String({ description: "Task id from task_start." }),
			lines: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: LOG_MAX_LINES,
					description: `Number of lines from the end (default ${LOG_DEFAULT_LINES}, max ${LOG_MAX_LINES}).`,
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			if (signal?.aborted) throw new Error("task_log aborted");
			const meta = requireTask(params.id);
			const lines = Math.min(LOG_MAX_LINES, Math.max(1, Math.floor(params.lines ?? LOG_DEFAULT_LINES)));
			const tail = manager.tail(meta, lines);
			const clipped = clipTail(tail.text, LOG_MAX_CHARS);
			const truncated = tail.truncated || clipped.truncated;
			const header = `Task ${meta.id} (${meta.status}) · log ${tail.logPath} · ${formatBytes(tail.bytes)} · last ${lines} line(s)${truncated ? " · truncated" : ""}`;
			let body: string;
			if (clipped.text.length > 0) body = `${header}\n\n${clipped.text}`;
			else if (truncated) body = `${header}\n\n(last output is larger than the read window; read the log file directly)`;
			else body = `${header}\n\n(no output yet)`;
			return {
				content: [{ type: "text", text: body }],
				details: { ...manager.detailsOf(meta), truncated },
			};
		},
	}));

	pi.registerTool(defineTool({
		name: "task_stop",
		label: "Stop Background Task",
		description:
			"Stop a running background task by killing its process tree (the command and its children). Safe to call on a task that already finished.",
		promptSnippet: "Stop a running background task",
		parameters: Type.Object({
			id: Type.String({ description: "Task id from task_start." }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			if (signal?.aborted) throw new Error("task_stop aborted");
			const before = requireTask(params.id);
			if (before.status !== "running") {
				return {
					content: [{ type: "text", text: `Task ${before.id} is already ${before.status}.` }],
					details: manager.detailsOf(before),
				};
			}
			const meta = (await manager.cancel(before.id)) ?? before;
			return {
				content: [{ type: "text", text: `Stopped background task ${meta.id} (${meta.status}).` }],
				details: manager.detailsOf(meta),
			};
		},
	}));

	pi.registerCommand("tasks", {
		description: "List background tasks in this session",
		handler: async (_args, ctx) => {
			const metas = manager.list();
			if (metas.length === 0) {
				ctx.ui.notify("No background tasks in this session.", "info");
				return;
			}
			const now = Date.now();
			const lines = metas.map((meta) => {
				const details = manager.detailsOf(meta);
				return `${formatTaskLine(meta, now)}\n  log: ${details.logPath} (${formatBytes(details.logBytes)})`;
			});
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
