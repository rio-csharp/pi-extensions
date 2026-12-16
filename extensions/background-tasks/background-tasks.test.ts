import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import backgroundTasks from "./index.ts";
import { isProcessAlive, buildPosixScript, buildWindowsScript } from "./runner.ts";
import { readExitAt, readLogTailAt, readMetaAt, taskDir, writeMetaAt } from "./store.ts";
import { formatElapsed } from "./format.ts";
import { sanitizeOutput } from "./text.ts";
import type { TaskMeta } from "./types.ts";

interface ToolResult {
	content: { type: string; text?: string }[];
	details: Record<string, any>;
}

type TestTool = {
	name: string;
	execute(
		id: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	): Promise<ToolResult>;
};

type TestRenderer = (message: any, options: any, theme: any) => { render(width: number): string[] };

interface Instance {
	tools: Map<string, TestTool>;
	renderers: Map<string, TestRenderer>;
	notifications: { message: string; type: string }[];
	messages: { message: any; options: any }[];
	statuses: Map<string, string | undefined>;
	call(name: string, params?: Record<string, unknown>): Promise<ToolResult>;
	start(reason: string): Promise<void>;
	shutdown(reason: string): Promise<void>;
}

function createInstance(root: string, cwd: string, sessionId: string): Instance {
	const tools = new Map<string, TestTool>();
	const renderers = new Map<string, TestRenderer>();
	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	const notifications: { message: string; type: string }[] = [];
	const messages: { message: any; options: any }[] = [];
	const statuses = new Map<string, string | undefined>();
	const pi = {
		registerTool(tool: TestTool) { tools.set(tool.name, tool); },
		registerCommand() {},
		registerMessageRenderer(customType: string, renderer: TestRenderer) { renderers.set(customType, renderer); },
		on(event: string, handler: (event: any, ctx: any) => unknown) { handlers.set(event, handler); },
		sendMessage(message: any, options: any) { messages.push({ message, options }); },
	} as unknown as ExtensionAPI;
	backgroundTasks(pi);
	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			theme: { fg: (_token: string, text: string) => text, bold: (text: string) => text },
			notify(message: string, type: string) { notifications.push({ message, type }); },
			setStatus(key: string, text: string | undefined) { statuses.set(key, text); },
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
		},
	};
	const instance: Instance = {
		tools,
		renderers,
		notifications,
		messages,
		statuses,
		async call(name, params = {}) {
			const tool = tools.get(name);
			if (!tool) throw new Error(`Tool not registered: ${name}`);
			return tool.execute("call", params, undefined, undefined, ctx);
		},
		async start(reason) {
			await handlers.get("session_start")!({ type: "session_start", reason }, ctx);
		},
		async shutdown(reason) {
			await handlers.get("session_shutdown")!({ type: "session_shutdown", reason }, ctx);
		},
	};
	return instance;
}

function setup(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pi-bg-tasks-"));
	const cwd = mkdtempSync(join(tmpdir(), "pi-bg-cwd-"));
	const prior = process.env.PI_TASKS_DIR;
	process.env.PI_TASKS_DIR = root;
	const live: Instance[] = [];
	t.after(async () => {
		for (const instance of live.reverse()) {
			try {
				await instance.shutdown("new");
			} catch {
				// Already shut down.
			}
		}
		if (prior === undefined) delete process.env.PI_TASKS_DIR;
		else process.env.PI_TASKS_DIR = prior;
		rmSync(root, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	});
	const make = (sessionId = "session-a") => {
		const instance = createInstance(root, cwd, sessionId);
		live.push(instance);
		return instance;
	};
	return { root, cwd, make };
}

async function waitFor<T>(
	probe: () => T | undefined | false | Promise<T | undefined | false>,
	label: string,
	timeoutMs = 15_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const value = await probe();
			if (value) return value;
		} catch (error) {
			lastError = error;
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

function nodeCommand(source: string): string {
	return `"${process.execPath}" -e ${JSON.stringify(source)}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("task_start returns at once, task_log reads output, and task_stop kills the process", { timeout: 30_000 }, async (t) => {
	const { make, root } = setup(t);
	const instance = make();
	await instance.start("startup");

	const started = await instance.call("task_start", {
		command: nodeCommand('console.log("ready"); setInterval(() => {}, 1000)'),
		title: "waiter",
	});
	const id = started.details.id as string;
	const pid = started.details.pid as number;
	assert.match(id, /^[0-9a-f]{8}$/);
	assert.equal(started.details.status, "running");
	assert.ok(started.content[0].text?.includes(id));
	assert.equal(readMetaAt(root, id)?.status, "running");

	const log = await waitFor(async () => {
		const result = await instance.call("task_log", { id });
		return result.content[0].text?.includes("ready") ? result : undefined;
	}, "task log output");
	assert.ok(log.content[0].text?.includes(id));

	const listing = await instance.call("task_status", {});
	assert.ok(listing.content[0].text?.includes(id));
	assert.ok(listing.content[0].text?.includes("running"));
	const rowKey = `footer-row-background-task-${id}`;
	const row = instance.statuses.get(rowKey);
	assert.ok(row?.startsWith("1: "), "footer row is numbered");
	assert.ok(row?.includes("waiter"), "footer row shows the task title");
	assert.ok(row?.includes(id), "footer row shows the task id");

	const stopped = await instance.call("task_stop", { id });
	assert.equal(stopped.details.status, "canceled");
	await waitFor(() => !isProcessAlive(pid), "process exit after stop");
	const status = await instance.call("task_status", { id });
	assert.equal(status.details.status, "canceled");
	assert.equal(instance.statuses.get(rowKey), undefined);
});

test("a finished task reports exit code and output, and tells the agent once", { timeout: 30_000 }, async (t) => {
	const { make, root } = setup(t);
	const instance = make();
	await instance.start("startup");

	const started = await instance.call("task_start", {
		command: nodeCommand('console.log("done-ok")'),
	});
	const id = started.details.id as string;

	const message = await waitFor(() => instance.messages[0], "finish notification");
	assert.equal(message.options.deliverAs, "steer");
	assert.equal(message.options.triggerTurn, true);
	assert.equal(message.message.customType, "background-task");
	assert.ok(String(message.message.content).includes(id));
	assert.ok(String(message.message.content).includes("completed"));
	assert.ok(instance.notifications.some((entry) => entry.message.includes(id)));

	const status = await instance.call("task_status", { id });
	assert.equal(status.details.status, "completed");
	assert.equal(status.details.exitCode, 0);
	assert.ok(status.content[0].text?.includes("done-ok"));

	const log = await instance.call("task_log", { id, lines: 5 });
	assert.ok(log.content[0].text?.includes("done-ok"));
	assert.equal(readMetaAt(root, id)?.status, "completed");
	assert.equal(instance.messages.length, 1);

	const renderer = instance.renderers.get("background-task");
	assert.ok(renderer, "background-task renderer is registered");
	const theme = { fg: (_token: string, text: string) => text, bold: (text: string) => text };
	const options = {
		expanded: false,
		outputPad: 0,
		keyHint: (_key: string, description: string) => `ctrl+o ${description}`,
	};
	const collapsed = renderer(message.message, options, theme).render(200).join("\n");
	assert.ok(collapsed.includes("background task completed"));
	assert.ok(collapsed.includes("done-ok") || collapsed.includes(id));
	assert.ok(/\d+s/.test(collapsed));
	assert.ok(collapsed.includes("to expand"));
	const expanded = renderer(message.message, { ...options, expanded: true }, theme).render(200).join("\n");
	assert.ok(expanded.includes("Last output:"));
	assert.ok(expanded.includes("done-ok"));
});

test("task_log returns sanitized output without terminal escapes or secrets", { timeout: 30_000 }, async (t) => {
	const { make } = setup(t);
	const instance = make();
	await instance.start("startup");
	const source = 'process.stdout.write("\\u001b[31mred\\u001b[0m sk-abcdefghijklmnop12345\\n")';
	const started = await instance.call("task_start", { command: nodeCommand(source) });
	const id = started.details.id as string;

	const logged = await waitFor(async () => {
		const result = await instance.call("task_log", { id });
		return result.content[0].text?.includes("red") ? result : undefined;
	}, "sanitized log output");
	const text = logged.content[0].text!;
	assert.ok(text.includes("red"));
	assert.ok(!text.includes("\u001b"));
	assert.ok(!text.includes("sk-abcdefghijklmnop12345"));
	assert.ok(text.includes("<redacted>"));
});

test("a failing command is marked failed with its exit code", { timeout: 30_000 }, async (t) => {
	const { make } = setup(t);
	const instance = make();
	await instance.start("startup");

	const started = await instance.call("task_start", {
		command: nodeCommand("process.exit(3)"),
	});
	const id = started.details.id as string;
	await waitFor(() => instance.messages[0], "finish notification");
	const status = await instance.call("task_status", { id });
	assert.equal(status.details.status, "failed");
	assert.equal(status.details.exitCode, 3);
});

test("tasks survive /reload and are adopted; /new cancels them", { timeout: 30_000 }, async (t) => {
	const { make, root } = setup(t);
	const first = make();
	await first.start("startup");
	const started = await first.call("task_start", {
		command: nodeCommand("setInterval(() => {}, 1000)"),
	});
	const id = started.details.id as string;
	const pid = started.details.pid as number;

	await first.shutdown("reload");
	assert.equal(isProcessAlive(pid), true, "reload must keep the process alive");
	assert.equal(readMetaAt(root, id)?.status, "running");

	const second = make();
	await second.start("reload");
	const status = await second.call("task_status", { id });
	assert.equal(status.details.status, "running");
	const rowKey = `footer-row-background-task-${id}`;
	assert.ok(second.statuses.get(rowKey)?.includes(id), "reloaded instance restores the footer row");

	await second.shutdown("new");
	await waitFor(() => !isProcessAlive(pid), "process exit after /new");
	assert.equal(readMetaAt(root, id)?.status, "canceled");
	assert.equal(second.statuses.get(rowKey), undefined);
});

test("lookups are limited to the current session and reject bad ids", { timeout: 30_000 }, async (t) => {
	const { make, root } = setup(t);
	const a = make("session-a");
	await a.start("startup");
	const started = await a.call("task_start", { command: nodeCommand("console.log(1)") });
	const id = started.details.id as string;

	const b = make("session-b");
	await b.start("startup");
	await assert.rejects(() => b.call("task_status", { id }), /Unknown task/);
	await assert.rejects(() => b.call("task_log", { id }), /Unknown task/);
	await assert.rejects(() => b.call("task_stop", { id }), /Unknown task/);
	await assert.rejects(() => a.call("task_status", { id: "../../secret" }), /Unknown task/);
	await assert.rejects(() => a.call("task_start", { command: nodeCommand("console.log(1)"), cwd: join(root, "missing") }), /Working directory does not exist/);
});

test("log tail reads bounded slices and reports truncation", { timeout: 15_000 }, async (t) => {
	const { root } = setup(t);
	const id = "a1b2c3d4";
	mkdirSync(taskDir(root, id), { recursive: true });
	const logPath = join(taskDir(root, id), "output.log");
	writeFileSync(logPath, "one\ntwo\nthree\n");
	const tail = readLogTailAt(root, id, 2);
	assert.equal(tail.text, "two\nthree");
	assert.equal(tail.truncated, true);
	assert.equal(tail.bytes, 14);
	assert.equal(readLogTailAt(root, id, 10).text, "one\ntwo\nthree");
	assert.equal(readLogTailAt(root, id, 10).truncated, false);

	const lines: string[] = [];
	for (let i = 0; i < 80_000; i++) lines.push(`line-${i}`);
	const big = `${lines.join("\n")}\n`;
	assert.ok(big.length > 512 * 1024);
	writeFileSync(logPath, big);
	const bigTail = readLogTailAt(root, id, 2);
	assert.equal(bigTail.text, "line-79998\nline-79999");
	assert.equal(bigTail.truncated, true);
	assert.equal(bigTail.bytes, Buffer.byteLength(big));

	writeFileSync(join(taskDir(root, id), "exit.code"), "7\r\n");
	const exit = readExitAt(root, id);
	assert.equal(exit?.code, 7);
	assert.ok((exit?.finishedAt ?? 0) > 0);
});

test("format, wrapper and sanitize helpers", () => {
	assert.equal(formatElapsed(0), "0s");
	assert.equal(formatElapsed(65_000), "1m 5s");
	assert.equal(formatElapsed(3_720_000), "1h 2m");

	const posix = buildPosixScript("npm run dev", "/work dir");
	assert.ok(posix.includes("trap "));
	assert.ok(posix.includes('exit_file="$(pwd)/exit.code"'));
	assert.ok(posix.includes("cd '/work dir' || exit 1"));
	assert.ok(posix.includes("npm run dev"));

	const windows = buildWindowsScript("npm run dev", "C:\\work dir");
	assert.ok(windows.includes('cd /d "C:\\work dir"'));
	assert.ok(windows.includes("npm run dev"));
	assert.ok(windows.includes('>"%~dp0exit.code" echo %TASK_EXIT%'));

	assert.equal(sanitizeOutput("a\x1b[31mred\x1b[0m\x07b"), "aredb");
	assert.equal(sanitizeOutput("x\x1b]0;title\x07y"), "xy");
	assert.equal(sanitizeOutput("a\u202eb\x00c"), "abc");
	assert.equal(
		sanitizeOutput("key sk-abcdefghijklmnop12345 and token=secret123"),
		"key <redacted> and token=<redacted>",
	);
});

test("a task completed during the reload gap notifies the new instance", { timeout: 30_000 }, async (t) => {
	const { make, root } = setup(t);
	const first = make();
	await first.start("startup");
	const started = await first.call("task_start", {
		command: nodeCommand("setTimeout(() => process.exit(0), 600)"),
	});
	const id = started.details.id as string;
	await first.shutdown("reload");

	// Simulate the old process overwriting the exit record while no extension instance polls.
	await waitFor(() => readExitAt(root, id) !== undefined, "exit record");
	const second = make();
	await second.start("reload");
	await waitFor(() => second.messages[0], "finish notification after adoption");
	const text = String(second.messages[0]!.message.content);
	assert.ok(text.includes(id));
	assert.ok(text.includes("completed"));
});

test("metadata written by hand is validated", { timeout: 15_000 }, async (t) => {
	const { root } = setup(t);
	const id = "deadbeef";
	mkdirSync(taskDir(root, id), { recursive: true });
	writeFileSync(join(taskDir(root, id), "meta.json"), "{bad json", "utf8");
	assert.equal(readMetaAt(root, id), undefined);
	const meta: TaskMeta = {
		id,
		command: "echo hi",
		cwd: "/tmp",
		pid: 999_999,
		startedAt: 1,
		sessionId: "s",
		status: "running",
	};
	writeMetaAt(root, meta);
	assert.deepEqual(readMetaAt(root, id), meta);
	writeFileSync(join(taskDir(root, id), "meta.json"), JSON.stringify({ ...meta, status: "weird" }), "utf8");
	assert.equal(readMetaAt(root, id), undefined);
});
