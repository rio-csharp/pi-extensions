import { clipTail, oneLine, sanitizeOutput } from "./text.ts";
import type { LogTail, TaskMeta } from "./types.ts";

const MAX_NAME_CHARS = 80;

export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
}

function statusLabel(meta: TaskMeta): string {
	if (meta.status === "failed" && meta.exitCode !== undefined) return `failed (exit ${meta.exitCode})`;
	return meta.status;
}

function taskName(meta: TaskMeta): string {
	return clipTail(oneLine(meta.title || meta.command), MAX_NAME_CHARS).text;
}

export function formatTaskLine(meta: TaskMeta, now = Date.now()): string {
	const elapsed = formatElapsed((meta.finishedAt ?? now) - meta.startedAt);
	return `${meta.id}  ${statusLabel(meta)}  ${elapsed}  ${taskName(meta)}`;
}

export function formatTaskDetail(meta: TaskMeta, log: LogTail | undefined, now = Date.now()): string {
	const lines = [`id: ${meta.id}`, `status: ${statusLabel(meta)}`];
	if (meta.title) lines.push(`title: ${oneLine(meta.title)}`);
	lines.push(
		`command: ${sanitizeOutput(meta.command).trim()}`,
		`cwd: ${oneLine(meta.cwd)}`,
		`pid: ${meta.pid}`,
		`started: ${new Date(meta.startedAt).toISOString()}`,
		`elapsed: ${formatElapsed((meta.finishedAt ?? now) - meta.startedAt)}`,
	);
	if (meta.finishedAt !== undefined) lines.push(`finished: ${new Date(meta.finishedAt).toISOString()}`);
	if (meta.exitCode !== undefined) lines.push(`exitCode: ${meta.exitCode}`);
	if (log) lines.push(`log: ${log.logPath} (${formatBytes(log.bytes)})`);
	if (log && log.text.length > 0) {
		lines.push("", `--- last output${log.truncated ? " (truncated)" : ""} ---`, log.text);
	}
	return lines.join("\n");
}

export function formatFinishedNotice(meta: TaskMeta, tail: string): string {
	const exit = meta.exitCode !== undefined ? ` (exit code ${meta.exitCode})` : "";
	const title = meta.title ? ` "${oneLine(meta.title)}"` : "";
	const lines = [
		`[background task] Task ${meta.id}${title} ${meta.status}${exit}.`,
		`Command: ${oneLine(meta.command)}`,
	];
	if (meta.status === "lost") {
		lines.push("The process ended without an exit code (the wrapper did not finish).");
	}
	if (tail.trim().length > 0) lines.push("", "Last output:", tail);
	return lines.join("\n");
}
