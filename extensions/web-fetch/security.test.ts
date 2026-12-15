import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import webFetchExtension from "./index.ts";
import { fetchPage } from "./fetch.ts";

test("rejects insecure endpoints and missing API keys before any request", async () => {
	await assert.rejects(
		fetchPage({
			endpoint: "http://api.deepseek.com/v1/tools/fetch",
			apiKey: "secret-token",
			warnings: [],
		}, "https://example.com/"),
		/HTTPS/,
	);
	await assert.rejects(
		fetchPage({
			endpoint: "https://api.deepseek.com/v1/tools/fetch",
			apiKey: undefined,
			warnings: [],
		}, "https://example.com/"),
		/API key/,
	);
});

test("registers only web_fetch and serves cached slices without fetching again", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "web-fetch-security-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousKey = process.env.WEB_FETCH_SECURITY_KEY;
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.WEB_FETCH_SECURITY_KEY = "e2e-secret";
	writeFileSync(join(dir, "web-fetch.json"), JSON.stringify({ apiKey: "$WEB_FETCH_SECURITY_KEY" }));
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		if (previousKey === undefined) delete process.env.WEB_FETCH_SECURITY_KEY;
		else process.env.WEB_FETCH_SECURITY_KEY = previousKey;
	});

	const tools: Array<{
		name: string;
		execute: (
			id: string,
			params: Record<string, unknown>,
			signal?: AbortSignal,
		) => Promise<{ content: Array<{ text?: string }>; details?: Record<string, unknown> }>;
	}> = [];
	const pi = {
		registerTool(tool: (typeof tools)[number]) {
			tools.push(tool);
		},
		on() {},
	} as unknown as ExtensionAPI;
	webFetchExtension(pi);
	assert.deepEqual(tools.map((tool) => tool.name), ["web_fetch"]);

	let fetchCalls = 0;
	t.mock.method(globalThis, "fetch", async () => {
		fetchCalls += 1;
		return new Response(JSON.stringify({ title: "Doc", content: "0123456789" }), {
			headers: { "content-type": "application/json" },
		});
	});

	const first = await tools[0]!.execute("call-1", { url: "https://example.com/doc", maxChars: 5 });
	assert.equal(fetchCalls, 1);
	const firstText = first.content[0]?.text ?? "";
	assert.match(firstText, /^# Doc\nhttps:\/\/example\.com\/doc\n\n01234/);
	assert.match(firstText, /offset=5 to continue without re-fetching/);
	assert.equal(first.details?.cached, false);
	assert.equal(first.details?.totalChars, 10);

	const second = await tools[0]!.execute("call-2", { url: "https://example.com/doc", offset: 5, maxChars: 5 });
	assert.equal(fetchCalls, 1);
	const secondText = second.content[0]?.text ?? "";
	assert.match(secondText, /^# Doc\nhttps:\/\/example\.com\/doc\n\[Cached at .+\]\n\n56789/);
	assert.match(secondText, /end of content/);
	assert.equal(second.details?.cached, true);
	assert.equal(typeof second.details?.cachedAt, "string");

	const beyond = await tools[0]!.execute("call-3", { url: "https://example.com/doc", offset: 99, maxChars: 5 });
	assert.equal(fetchCalls, 1);
	assert.match(beyond.content[0]?.text ?? "", /Offset 99 is at or beyond the end/);

	const refreshed = await tools[0]!.execute("call-4", { url: "https://example.com/doc", maxChars: 5, refresh: true });
	assert.equal(fetchCalls, 2);
	assert.equal(refreshed.details?.cached, false);
});
