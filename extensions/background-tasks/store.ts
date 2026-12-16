import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { sanitizeOutput } from "./text.ts";
import type { ExitRecord, LogTail, TaskMeta, TaskStatus } from "./types.ts";

export const META_FILE = "meta.json";
export const LOG_FILE = "output.log";
export const EXIT_FILE = "exit.code";
export const POSIX_SCRIPT = "run.sh";
export const WINDOWS_SCRIPT = "run.cmd";

const ID_PATTERN = /^[0-9a-f]{8}$/;
const STATUSES = new Set<TaskStatus>(["running", "completed", "failed", "canceled", "lost"]);
const MAX_LOG_TAIL_BYTES = 512 * 1024;

export function newTaskId(): string {
	return randomBytes(4).toString("hex");
}

export function isTaskId(id: string): boolean {
	return ID_PATTERN.test(id);
}

export function taskDir(root: string, id: string): string {
	if (!isTaskId(id)) throw new Error(`Invalid task id: ${JSON.stringify(id)}`);
	return join(root, id);
}

export function taskExists(root: string, id: string): boolean {
	return isTaskId(id) && existsSync(taskDir(root, id));
}

export function logPathAt(root: string, id: string): string {
	return join(taskDir(root, id), LOG_FILE);
}

export function removeTaskAt(root: string, id: string): void {
	if (!isTaskId(id)) return;
	rmSync(taskDir(root, id), { recursive: true, force: true });
}

export function readMetaAt(root: string, id: string): TaskMeta | undefined {
	if (!isTaskId(id)) return undefined;
	try {
		const meta = JSON.parse(readFileSync(join(taskDir(root, id), META_FILE), "utf8")) as Partial<TaskMeta>;
		if (!meta || meta.id !== id) return undefined;
		if (typeof meta.command !== "string" || typeof meta.cwd !== "string") return undefined;
		if (typeof meta.sessionId !== "string" || !STATUSES.has(meta.status as TaskStatus)) return undefined;
		if (!Number.isInteger(meta.pid) || (meta.pid as number) <= 0) return undefined;
		if (typeof meta.startedAt !== "number" || !Number.isFinite(meta.startedAt)) return undefined;
		if (meta.title !== undefined && typeof meta.title !== "string") return undefined;
		if (meta.exitCode !== undefined && typeof meta.exitCode !== "number") return undefined;
		if (meta.finishedAt !== undefined && typeof meta.finishedAt !== "number") return undefined;
		return meta as TaskMeta;
	} catch {
		return undefined;
	}
}

export function writeMetaAt(root: string, meta: TaskMeta): void {
	const dir = taskDir(root, meta.id);
	const tmp = join(dir, `${META_FILE}.tmp`);
	writeFileSync(tmp, JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, join(dir, META_FILE));
}

export function listMetaAt(root: string): TaskMeta[] {
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const metas: TaskMeta[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !isTaskId(entry.name)) continue;
		const meta = readMetaAt(root, entry.name);
		if (meta) metas.push(meta);
	}
	metas.sort((a, b) => b.startedAt - a.startedAt);
	return metas;
}

export function readExitAt(root: string, id: string): ExitRecord | undefined {
	if (!isTaskId(id)) return undefined;
	const file = join(taskDir(root, id), EXIT_FILE);
	try {
		const raw = readFileSync(file, "utf8").trim();
		if (!/^-?\d+$/.test(raw)) return undefined;
		const code = Number.parseInt(raw, 10);
		if (!Number.isSafeInteger(code)) return undefined;
		return { code, finishedAt: statSync(file).mtimeMs };
	} catch {
		return undefined;
	}
}

/**
 * Read the last `lines` lines of a task log without loading the whole file.
 * The returned text is sanitized (terminal controls removed, secrets redacted)
 * because it goes into tool output and notifications.
 */
export function readLogTailAt(root: string, id: string, lines: number): LogTail {
	const logPath = logPathAt(root, id);
	let bytes = 0;
	try {
		bytes = statSync(logPath).size;
	} catch {
		return { text: "", logPath, bytes: 0, truncated: false };
	}
	const wanted = Math.max(1, Math.floor(lines));
	const start = Math.max(0, bytes - MAX_LOG_TAIL_BYTES);
	let text = "";
	if (bytes > start) {
		const buffer = Buffer.alloc(bytes - start);
		const fd = openSync(logPath, "r");
		try {
			let read = 0;
			while (read < buffer.length) {
				const n = readSync(fd, buffer, read, buffer.length - read, start + read);
				if (n <= 0) break;
				read += n;
			}
			text = buffer.subarray(0, read).toString("utf8");
		} finally {
			closeSync(fd);
		}
	}
	let truncated = start > 0;
	if (start > 0) {
		// The chunk may start in the middle of a line; drop that partial line.
		const newline = text.indexOf("\n");
		text = newline === -1 ? "" : text.slice(newline + 1);
	}
	const all = text.split(/\r?\n/);
	// A trailing newline creates one empty element; keep the real lines only.
	if (all.length > 0 && all[all.length - 1] === "") all.pop();
	let selected = all;
	if (all.length > wanted) {
		truncated = true;
		selected = all.slice(all.length - wanted);
	}
	return { text: sanitizeOutput(selected.join("\n")), logPath, bytes, truncated };
}
