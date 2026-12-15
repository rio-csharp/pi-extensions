import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import webSearchExtension from "./index.ts";
import type { WebSearchConfig } from "./config.ts";
import { searchWeb } from "./search.ts";

const config: WebSearchConfig = {
	endpoint: "https://api.deepseek.com/v1/tools/search",
	apiKey: "secret-token",
	warnings: [],
};

test("rejects insecure endpoints and missing API keys before any request", async () => {
	await assert.rejects(
		searchWeb({ ...config, endpoint: "http://api.deepseek.com/v1/tools/search" }, "q", 8),
		/HTTPS/,
	);
	await assert.rejects(searchWeb({ ...config, apiKey: undefined }, "q", 8), /API key/);
});

test("registers only web_search and returns navigation text through the extension", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "web-search-security-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousKey = process.env.WEB_SEARCH_SECURITY_KEY;
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.WEB_SEARCH_SECURITY_KEY = "e2e-secret";
	writeFileSync(join(dir, "web-search.json"), JSON.stringify({ apiKey: "$WEB_SEARCH_SECURITY_KEY" }));
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		if (previousKey === undefined) delete process.env.WEB_SEARCH_SECURITY_KEY;
		else process.env.WEB_SEARCH_SECURITY_KEY = previousKey;
	});

	const tools: Array<{
		name: string;
		execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: Array<{ text?: string }> }>;
	}> = [];
	const pi = {
		registerTool(tool: (typeof tools)[number]) {
			tools.push(tool);
		},
		on() {},
	} as unknown as ExtensionAPI;
	webSearchExtension(pi);
	assert.deepEqual(tools.map((tool) => tool.name), ["web_search"]);

	t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { need_content: boolean };
		assert.equal(body.need_content, false);
		return new Response(JSON.stringify({
			results: [{ title: "Result", url: "https://example.com/", snippet: "Snippet" }],
		}), { headers: { "content-type": "application/json" } });
	});

	const result = await tools[0]!.execute("call", { query: "test query", limit: 1 });
	const text = result.content[0]?.text ?? "";
	assert.match(text, /^1\. Result\n   https:\/\/example\.com\/\n   Snippet$/);
});
