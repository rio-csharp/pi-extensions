import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import keepModelOnNew from "./index.ts";

interface Model {
	provider: string;
	id: string;
}

type Handler = (event: any, ctx: any) => unknown | Promise<unknown>;

const DEFAULT_MODEL: Model = { provider: "opendesign", id: "deepseek-flash" };
const OTHER_MODEL: Model = { provider: "daseinai", id: "gpt-6.3-astra" };

function createHarness() {
	const handlers = new Map<string, Handler[]>();
	const notifications: string[] = [];
	const switched: Model[] = [];
	const available = new Map<string, Model>();
	let currentModel: Model | undefined;
	let setModelResult = true;

	const ctx = {
		modelRegistry: {
			find(provider: string, id: string) {
				return available.get(`${provider}/${id}`);
			},
		},
		ui: {
			notify(message: string) {
				notifications.push(message);
			},
		},
		get model() {
			return currentModel;
		},
	} as unknown as ExtensionContext;

	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		async setModel(model: Model) {
			if (!setModelResult) return false;
			switched.push(model);
			currentModel = model;
			for (const handler of handlers.get("model_select") ?? []) {
				await handler({ type: "model_select", model, previousModel: undefined, source: "set" }, ctx);
			}
			return true;
		},
	} as unknown as ExtensionAPI;

	keepModelOnNew(pi);

	return {
		ctx,
		notifications,
		switched,
		registerModel(model: Model) {
			available.set(`${model.provider}/${model.id}`, model);
		},
		setCurrentModel(model: Model | undefined) {
			currentModel = model;
		},
		setSetModelResult(result: boolean) {
			setModelResult = result;
		},
		async emit(event: string, payload: Record<string, unknown> = {}) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		},
	};
}

async function startSession(harness: ReturnType<typeof createHarness>, reason: string, model = DEFAULT_MODEL) {
	harness.setCurrentModel(model);
	await harness.emit("session_start", { type: "session_start", reason });
}

test("restores the selected model when a new session starts", async () => {
	const harness = createHarness();
	await startSession(harness, "startup");
	harness.registerModel(OTHER_MODEL);
	await harness.emit("model_select", { type: "model_select", model: OTHER_MODEL, source: "set" });

	// pi resolves /new from the default model before session_start fires.
	await startSession(harness, "new");

	assert.deepEqual(harness.switched, [OTHER_MODEL]);
	assert.deepEqual(harness.ctx.model, OTHER_MODEL);
});

test("does not switch again when the new session already has the cached model", async () => {
	const harness = createHarness();
	await startSession(harness, "startup");
	harness.registerModel(OTHER_MODEL);
	await harness.emit("model_select", { type: "model_select", model: OTHER_MODEL, source: "set" });

	await startSession(harness, "new", OTHER_MODEL);

	assert.deepEqual(harness.switched, []);
	assert.deepEqual(harness.ctx.model, OTHER_MODEL);
});

test("silently ignores a cached model that no longer exists", async () => {
	const harness = createHarness();
	await startSession(harness, "startup");
	await harness.emit("model_select", { type: "model_select", model: OTHER_MODEL, source: "set" });

	await startSession(harness, "new");

	assert.deepEqual(harness.switched, []);
	assert.deepEqual(harness.notifications, []);
	assert.deepEqual(harness.ctx.model, DEFAULT_MODEL);
});

test("notifies when restoring the model fails", async () => {
	const harness = createHarness();
	harness.registerModel(OTHER_MODEL);
	harness.setSetModelResult(false);
	await startSession(harness, "startup");
	await harness.emit("model_select", { type: "model_select", model: OTHER_MODEL, source: "set" });

	await startSession(harness, "new");

	assert.deepEqual(harness.switched, []);
	assert.match(harness.notifications[0] ?? "", /daseinai\/gpt-6\.3-astra/);
});

test("tracks models restored by non-new session starts", async () => {
	const harness = createHarness();
	await startSession(harness, "startup", DEFAULT_MODEL);
	await startSession(harness, "resume", OTHER_MODEL);
	harness.registerModel(OTHER_MODEL);

	await startSession(harness, "new", DEFAULT_MODEL);

	assert.deepEqual(harness.switched, [OTHER_MODEL]);
	assert.deepEqual(harness.ctx.model, OTHER_MODEL);
});
