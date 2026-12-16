import { statSync } from "node:fs";
import {
	listMetaAt,
	logPathAt,
	newTaskId,
	readExitAt,
	readLogTailAt,
	readMetaAt,
	taskExists,
	writeMetaAt,
} from "./store.ts";
import { isProcessAlive, killProcessTree, startTask } from "./runner.ts";
import { tasksRoot } from "./paths.ts";
import { oneLine } from "./text.ts";
import type { LogTail, TaskDetails, TaskMeta } from "./types.ts";

export interface TaskManagerOptions {
	root?: string;
	pollMs?: number;
	onFinish?: (meta: TaskMeta) => void;
	onChange?: () => void;
}

export interface CreateTaskInput {
	command: string;
	cwd: string;
	title?: string;
	sessionId: string;
}

export class TaskManager {
	private readonly root: string;
	private readonly pollMs: number;
	private readonly onFinish?: (meta: TaskMeta) => void;
	private readonly onChange?: () => void;
	/** Running tasks of the current session, keyed by id. Updated in place on reconcile. */
	private readonly active = new Map<string, TaskMeta>();
	private sessionId: string | undefined;
	private timer?: ReturnType<typeof setInterval>;

	constructor(options: TaskManagerOptions = {}) {
		this.root = options.root ?? tasksRoot();
		this.pollMs = options.pollMs ?? 500;
		this.onFinish = options.onFinish;
		this.onChange = options.onChange;
	}

	/** Bind to a session and adopt running tasks left on disk (for example after /reload). */
	attach(sessionId: string): void {
		this.stopTimer();
		this.sessionId = sessionId;
		this.active.clear();
		for (const meta of listMetaAt(this.root)) {
			if (meta.sessionId === sessionId && meta.status === "running") this.active.set(meta.id, meta);
		}
		// Reconcile adopted tasks right away so tasks that ended during the reload
		// gap report their result and notify the agent.
		this.check();
		this.syncTimer();
		this.notifyChange();
	}

	/**
	 * Stop polling. On /reload the tasks keep running on disk for the next
	 * instance to adopt; every other reason (new, quit, resume, fork) kills them.
	 */
	async shutdown(reason: string): Promise<void> {
		this.stopTimer();
		const sessionId = this.sessionId;
		const tasks = [...this.active.values()];
		this.active.clear();
		if (reason !== "reload" && sessionId !== undefined) {
			await Promise.all(tasks.map(async (meta) => {
				if (meta.sessionId !== sessionId) return;
				await killProcessTree(meta.pid);
				const latest = readMetaAt(this.root, meta.id);
				if (latest?.status !== "running") return;
				writeMetaAt(this.root, { ...latest, status: "canceled", finishedAt: Date.now() });
			}));
		}
		this.sessionId = undefined;
		this.notifyChange();
	}

	async create(input: CreateTaskInput): Promise<TaskMeta> {
		const id = this.allocateId();
		this.sessionId ??= input.sessionId;
		const meta = await startTask(this.root, { ...input, id, startedAt: Date.now() });
		this.active.set(id, meta);
		this.syncTimer();
		this.notifyChange();
		return meta;
	}

	get(id: string): TaskMeta | undefined {
		const meta = readMetaAt(this.root, id);
		if (!meta || meta.sessionId !== this.sessionId) return undefined;
		return meta.status === "running" ? this.reconcile(meta, false) : meta;
	}

	list(): TaskMeta[] {
		return listMetaAt(this.root)
			.filter((meta) => meta.sessionId === this.sessionId)
			.map((meta) => (meta.status === "running" ? this.reconcile(meta, false) : meta));
	}

	tail(meta: TaskMeta, lines: number): LogTail {
		return readLogTailAt(this.root, meta.id, lines);
	}

	async cancel(id: string): Promise<TaskMeta | undefined> {
		const meta = this.get(id);
		if (!meta) return undefined;
		if (meta.status !== "running") return meta;
		await killProcessTree(meta.pid);
		this.active.delete(meta.id);
		const latest = readMetaAt(this.root, meta.id) ?? meta;
		if (latest.status !== "running") {
			this.syncTimer();
			this.notifyChange();
			return latest;
		}
		const updated: TaskMeta = { ...latest, status: "canceled", finishedAt: Date.now() };
		writeMetaAt(this.root, updated);
		this.syncTimer();
		this.notifyChange();
		return updated;
	}

	runningCount(): number {
		return this.active.size;
	}

	/** Running tasks of this session, oldest first, for the footer rows. */
	runningTasks(): TaskMeta[] {
		return [...this.active.values()].sort((a, b) => a.startedAt - b.startedAt);
	}

	detailsOf(meta: TaskMeta): TaskDetails {
		const logPath = logPathAt(this.root, meta.id);
		let logBytes = 0;
		try {
			logBytes = statSync(logPath).size;
		} catch {
			// No log yet.
		}
		return {
			id: meta.id,
			status: meta.status,
			title: meta.title ? oneLine(meta.title) : undefined,
			command: oneLine(meta.command),
			cwd: oneLine(meta.cwd),
			pid: meta.pid,
			startedAt: meta.startedAt,
			finishedAt: meta.finishedAt,
			exitCode: meta.exitCode,
			logPath,
			logBytes,
		};
	}

	/** Poll running tasks. Tool lookups reconcile silently; only this path notifies. */
	check(): void {
		for (const meta of [...this.active.values()]) this.reconcile(meta, true);
	}

	private reconcile(meta: TaskMeta, notify: boolean): TaskMeta {
		if (meta.status !== "running") return meta;
		const exit = readExitAt(this.root, meta.id);
		let next: TaskMeta | undefined;
		if (exit) {
			next = {
				...meta,
				status: exit.code === 0 ? "completed" : "failed",
				exitCode: exit.code,
				finishedAt: exit.finishedAt,
			};
		} else if (!isProcessAlive(meta.pid)) {
			next = { ...meta, status: "lost", finishedAt: Date.now() };
		}
		if (!next) return meta;
		writeMetaAt(this.root, next);
		this.active.delete(meta.id);
		this.syncTimer();
		this.notifyChange();
		if (notify && next.sessionId === this.sessionId) {
			try {
				this.onFinish?.(next);
			} catch {
				// Notifications are best effort; the result stays on disk.
			}
		}
		return next;
	}

	private allocateId(): string {
		for (let attempt = 0; attempt < 8; attempt++) {
			const id = newTaskId();
			if (!taskExists(this.root, id)) return id;
		}
		throw new Error("Could not allocate a task id.");
	}

	private syncTimer(): void {
		if (this.sessionId !== undefined && this.active.size > 0) {
			if (!this.timer) {
				this.timer = setInterval(() => this.check(), this.pollMs);
				this.timer.unref?.();
			}
		} else {
			this.stopTimer();
		}
	}

	private stopTimer(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	private notifyChange(): void {
		try {
			this.onChange?.();
		} catch {
			// UI updates are best effort.
		}
	}
}
