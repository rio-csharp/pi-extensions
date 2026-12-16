import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	LOG_FILE,
	POSIX_SCRIPT,
	WINDOWS_SCRIPT,
	removeTaskAt,
	taskDir,
	writeMetaAt,
} from "./store.ts";
import type { TaskMeta } from "./types.ts";

export interface StartInput {
	id: string;
	command: string;
	cwd: string;
	title?: string;
	sessionId: string;
	startedAt: number;
}

const IS_WINDOWS = process.platform === "win32";

/** Quote a value for POSIX /bin/sh. */
function shQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildPosixScript(command: string, cwd: string): string {
	const body = command.replace(/\r\n/g, "\n").trim();
	return [
		"#!/bin/sh",
		`exit_file="$(pwd)/exit.code"`,
		`trap 'status=$?; printf "%s\\n" "$status" > "$exit_file"' EXIT`,
		`cd ${shQuote(cwd)} || exit 1`,
		body,
		"",
	].join("\n");
}

export function buildWindowsScript(command: string, cwd: string): string {
	// cmd runs one line at a time; join multi-line commands with `&`.
	const body = command
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.join(" & ");
	const exitFile = `%~dp0exit.code`;
	return [
		"@echo off",
		"setlocal",
		`cd /d "${cwd}"`,
		"if errorlevel 1 (",
		`  >"${exitFile}" echo 1`,
		"  exit /b 1",
		")",
		'set "TASK_EXIT=1"',
		body,
		'set "TASK_EXIT=%ERRORLEVEL%"',
		`>"${exitFile}" echo %TASK_EXIT%`,
		"exit /b %TASK_EXIT%",
		"",
	].join("\r\n");
}

function system32(...parts: string[]): string {
	return join(process.env.SystemRoot || "C:\\Windows", "System32", ...parts);
}

function waitForSpawn(child: ChildProcess): Promise<void> {
	return new Promise((resolve, reject) => {
		const onSpawn = () => {
			cleanup();
			resolve();
		};
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};
		const cleanup = () => {
			child.off("spawn", onSpawn);
			child.off("error", onError);
		};
		child.once("spawn", onSpawn);
		child.once("error", onError);
	});
}

/**
 * Run the command through a small wrapper script. The wrapper writes its exit
 * code to `exit.code` in the task directory, so a later extension instance can
 * still tell how the command ended without holding the ChildProcess handle.
 */
export async function startTask(root: string, input: StartInput): Promise<TaskMeta> {
	const dir = taskDir(root, input.id);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const scriptName = IS_WINDOWS ? WINDOWS_SCRIPT : POSIX_SCRIPT;
	const script = IS_WINDOWS
		? buildWindowsScript(input.command, input.cwd)
		: buildPosixScript(input.command, input.cwd);
	writeFileSync(join(dir, scriptName), script, { encoding: "utf8", mode: 0o700 });

	const logFd = openSync(join(dir, LOG_FILE), "w", 0o600);
	let child: ChildProcess;
	try {
		child = IS_WINDOWS
			? spawn(system32("cmd.exe"), ["/d", "/c", scriptName], {
				cwd: dir,
				env: process.env,
				// detached: true breaks stdio fd inheritance on Windows (the log stays empty).
				// Pi does not need the wrapper to outlive it: /reload keeps the same process.
				detached: false,
				windowsHide: true,
				stdio: ["ignore", logFd, logFd],
			})
			: spawn("/bin/sh", [scriptName], {
				cwd: dir,
				env: process.env,
				// A new process group so killProcessTree can signal the whole task.
				detached: true,
				stdio: ["ignore", logFd, logFd],
			});
		await waitForSpawn(child);
	} catch (error) {
		removeTaskAt(root, input.id);
		throw new Error(`Failed to start task: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		closeSync(logFd);
	}
	child.on("error", () => {});
	child.unref();

	const pid = child.pid;
	if (pid === undefined) {
		removeTaskAt(root, input.id);
		throw new Error("Failed to start task: the process has no PID.");
	}
	const meta: TaskMeta = {
		id: input.id,
		title: input.title,
		command: input.command,
		cwd: input.cwd,
		pid,
		startedAt: input.startedAt,
		sessionId: input.sessionId,
		status: "running",
	};
	try {
		writeMetaAt(root, meta);
	} catch (error) {
		await killProcessTree(pid);
		removeTaskAt(root, input.id);
		throw error;
	}
	return meta;
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// Already gone.
		}
	}
}

/** Kill the task's process tree (the wrapper plus every child it started). */
export async function killProcessTree(pid: number, graceMs = 800): Promise<void> {
	if (!isProcessAlive(pid)) return;
	if (IS_WINDOWS) {
		spawnSync(system32("taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
			stdio: "ignore",
			timeout: 5000,
			windowsHide: true,
		});
		return;
	}
	signalGroup(pid, "SIGTERM");
	const deadline = Date.now() + graceMs;
	while (Date.now() < deadline) {
		await sleep(50);
		if (!isProcessAlive(pid)) return;
	}
	signalGroup(pid, "SIGKILL");
	const hardDeadline = Date.now() + 300;
	while (Date.now() < hardDeadline) {
		await sleep(25);
		if (!isProcessAlive(pid)) return;
	}
}
