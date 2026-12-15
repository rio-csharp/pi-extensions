import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => { resolve = done; });
	return { promise, resolve };
}

async function setup(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "provider-balance-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	writeFileSync(join(dir, "models.json"), JSON.stringify({
		providers: {
			relay: { baseUrl: "https://relay.example/v1", apiKey: "test-key" },
		},
	}));
	const { default: extension } = await import(`./index.ts?${encodeURIComponent(dir)}`) as typeof import("./index.ts");
	const handlers = new Map<string, (event: object, ctx: ExtensionContext) => void>();
	extension({ on: (name: string, handler: (event: object, ctx: ExtensionContext) => void) => handlers.set(name, handler) } as unknown as ExtensionAPI);
	interface TestRequest {
		url: URL;
		headers: Record<string, string>;
		signal: AbortSignal;
		reply: (remaining: number) => void;
		reading: Promise<void>;
	}
	const requests: TestRequest[] = [];
	const arrivals = new EventEmitter();
	const calls = { fetch: 0, providerAuth: 0 };
	t.mock.method(globalThis, "fetch", (url: URL, init: RequestInit) => {
		calls.fetch += 1;
		const body = deferred<{ remaining: number }>();
		const reading = deferred<void>();
		requests.push({
			url,
			headers: (init.headers ?? {}) as Record<string, string>,
			signal: init.signal!,
			reply: remaining => body.resolve({ remaining }),
			reading: reading.promise,
		});
		arrivals.emit("request");
		return Promise.resolve({ ok: true, json: () => { reading.resolve(); return body.promise; } } as Response);
	});
	const ticks: (() => void)[] = [];
	t.mock.method(globalThis, "setInterval", (tick: () => void) => { ticks.push(tick); });
	return {
		dir,
		calls,
		ticks,
		async nextRequest() {
			if (!requests.length) await once(arrivals, "request", { signal: AbortSignal.timeout(1500) });
			const request = requests.shift()!;
			await request.reading;
			return request;
		},
		session() {
			const manager = {};
			const status: (string | undefined)[] = [];
			const statusKeys: string[] = [];
			let model = { provider: "relay", id: "first" };
			let stale = false;
			let staleReads = 0;
			const live = <T>(value: T) => {
				if (stale) {
					staleReads++;
					throw new Error("Pi retired this context");
				}
				return value;
			};
			const ui = {
				theme: { fg: (_color: string, text: string) => text },
				setStatus: (key: string, text?: string) => {
					statusKeys.push(key);
					status.push(text);
				},
			};
			const modelRegistry = {
				async getProviderAuth(provider: string) {
					calls.providerAuth += 1;
					return provider === "relay" ? { auth: { apiKey: "test-key" } } : undefined;
				},
			};
			const emit = (name: string, event = {}) => handlers.get(name)!(event, {
				get mode() { return live("tui"); }, get hasUI() { return live(true); },
				get sessionManager() { return live(manager); }, get model() { return live(model); },
				get ui() { return live(ui); }, get modelRegistry() { return live(modelRegistry); },
			} as unknown as ExtensionContext);
			const shutdown = () => {
				if (stale) return;
				emit("session_shutdown");
				stale = true;
			};
			t.after(shutdown);
			return {
				status, statusKeys, emit, shutdown, get staleReads() { return staleReads; },
				select(id: string, provider = "relay") {
					const previousModel = model;
					model = { provider, id };
					emit("model_select", { model, previousModel });
				},
			};
		},
	};
}

test("probes {baseUrl}/usage with resolved auth and publishes under provider-balance", async t => {
	const { session, nextRequest } = await setup(t);
	const { status, statusKeys, emit } = session();
	emit("session_start");
	const request = await nextRequest();
	assert.equal(request.url.href, "https://relay.example/v1/usage");
	assert.equal(request.headers.Authorization, "Bearer test-key");
	request.reply(12.5);
	await setImmediate();
	assert.deepEqual(status, ["$12.50"]);
	assert.deepEqual(statusKeys, ["provider-balance"]);
});

test("a late provider result cannot overwrite the new model's balance on the same provider", async t => {
	const { session, nextRequest } = await setup(t);
	const { status, emit, select } = session();
	emit("session_start");
	const old = await nextRequest();
	select("second");
	const current = await nextRequest();
	assert.equal(old.signal.aborted, true);
	current.reply(23);
	await setImmediate();
	old.reply(98);
	await setImmediate();
	assert.deepEqual(status, ["$23.00"]);
	select("third", "another-provider");
	assert.equal(status.at(-1), undefined);
});

test("models.json comments and trailing commas are accepted", async t => {
	const { dir, session, nextRequest, calls } = await setup(t);
	writeFileSync(join(dir, "models.json"), `{
		// native models.json is JSONC
		"providers": {
			"relay": { "baseUrl": "https://relay.example/v1", "apiKey": "test-key", },
		},
	}`);
	const { emit } = session();
	emit("session_start");
	await nextRequest();
	assert.equal(calls.fetch, 1);
	assert.equal(calls.providerAuth, 1);
});

test("a !command apiKey in models.json is never executed or probed", async t => {
	const { dir, session, calls } = await setup(t);
	writeFileSync(join(dir, "models.json"), JSON.stringify({
		providers: { relay: { baseUrl: "https://relay.example/v1", apiKey: "!echo secret" } },
	}));
	const { emit } = session();
	emit("session_start");
	await setImmediate();
	assert.equal(calls.fetch, 0);
	assert.equal(calls.providerAuth, 0);
});

test("a queued timer and a pending response never read the retired provider context", async t => {
	const { session, nextRequest, ticks } = await setup(t);
	const old = session();
	old.emit("session_start");
	const pending = await nextRequest();
	old.shutdown();
	const replacement = session();
	replacement.emit("session_start");
	const current = await nextRequest();
	current.reply(42);
	ticks[0]!();
	assert.equal(pending.signal.aborted, true);
	pending.reply(98);
	await setImmediate();
	assert.equal(old.staleReads, 0);
	assert.deepEqual(old.status, [undefined]);
	assert.deepEqual(replacement.status, ["$42.00"]);
});
