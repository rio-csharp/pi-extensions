export type TaskStatus = "running" | "completed" | "failed" | "canceled" | "lost";

export interface TaskMeta {
	id: string;
	title?: string;
	command: string;
	cwd: string;
	pid: number;
	startedAt: number;
	sessionId: string;
	status: TaskStatus;
	exitCode?: number;
	finishedAt?: number;
}

export interface ExitRecord {
	code: number;
	finishedAt: number;
}

export interface LogTail {
	text: string;
	logPath: string;
	bytes: number;
	truncated: boolean;
}

export interface TaskDetails {
	id: string;
	status: TaskStatus;
	title?: string;
	command: string;
	cwd: string;
	pid: number;
	startedAt: number;
	finishedAt?: number;
	exitCode?: number;
	logPath: string;
	logBytes: number;
}
