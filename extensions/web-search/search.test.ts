import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebSearchConfig } from "./config.ts";
import { SearchCache, searchWeb } from "./search.ts";

const config: WebSearchConfig = {
	endpoint: "https://api.deepseek.com/v1/tools/search",
	apiKey: "test-secret",
	warnings: [],
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("sends a navigation-only request and cleans, dedupes, and truncates results", async () => {
	let requestedUrl = "";
	let requestedInit: RequestInit | undefined;
	const results = await searchWeb(config, "hello", 2, {
		fetchImpl: async (url, init) => {
			requestedUrl = String(url);
			requestedInit = init;
			return jsonResponse({
				results: [
					{
						title: "First\u0000 result",
						url: "https://example.com/page?id=1&utm_source=newsletter#section",
						snippet: "line one\nline two",
					},
					{
						title: "Duplicate",
						url: "https://example.com/page?id=1#other",
						snippet: "duplicate",
					},
					{
						title: "Fallback summary",
						url: "https://example.org/doc?adobe_mc=tracking",
						summary: "summary fallback",
					},
					{ title: "Missing url", url: "javascript:alert(1)", snippet: "bad" },
				],
			});
		},
	});

	assert.equal(requestedUrl, config.endpoint);
	assert.equal(requestedInit?.method, "POST");
	const headers = new Headers(requestedInit?.headers);
	assert.equal(headers.get("authorization"), "Bearer test-secret");
	assert.equal(headers.get("content-type"), "application/json");
	assert.deepEqual(JSON.parse(String(requestedInit?.body)), {
		query: "hello",
		count: 2,
		need_content: false,
	});
	assert.deepEqual(results, [
		{ title: "First result", url: "https://example.com/page?id=1", snippet: "line one line two" },
		{ title: "Fallback summary", url: "https://example.org/doc", snippet: "summary fallback" },
	]);
});

test("preserves full snippets and returns empty results for no hits", async () => {
	const snippet = "x".repeat(500);
	const results = await searchWeb(config, "long", 8, {
		fetchImpl: async () => jsonResponse({
			results: [{ title: "Long", url: "https://example.com/", snippet }],
		}),
	});
	assert.equal(results[0]!.snippet, snippet);

	const empty = await searchWeb(config, "missing", 8, {
		fetchImpl: async () => jsonResponse({ results: [] }),
	});
	assert.deepEqual(empty, []);
});

test("reports HTTP errors with sanitized and redacted text", async () => {
	await assert.rejects(
		searchWeb(config, "hello", 8, {
			fetchImpl: async () => jsonResponse({ error: { message: "bad\nkey test-secret leaked" } }, 401),
		}),
		(error: Error) => {
			assert.match(error.message, /DeepSeek search failed \(HTTP 401\)/);
			assert.match(error.message, /\[redacted\]/);
			assert.doesNotMatch(error.message, /test-secret|\n/);
			return true;
		},
	);
});

test("rejects redirects, invalid JSON, and oversized responses", async () => {
	await assert.rejects(
		searchWeb(config, "hello", 8, {
			fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
		}),
		/redirect/,
	);

	await assert.rejects(
		searchWeb(config, "hello", 8, { fetchImpl: async () => new Response("not json") }),
		/invalid JSON/,
	);

	const oversized = new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
			controller.close();
		},
	}));
	await assert.rejects(
		searchWeb(config, "hello", 8, { fetchImpl: async () => oversized }),
		/size limit/,
	);
});

test("caches the complete request and response on disk for identical queries", async () => {
	const dir = mkdtempSync(join(tmpdir(), "web-search-cache-"));
	try {
		const cache = new SearchCache(dir);
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls += 1;
			return jsonResponse({
				results: [{ title: "Cached", url: "https://example.com/cache", snippet: "cached snippet" }],
			});
		};

		const first = await searchWeb(config, "cached query", 3, { cache, fetchImpl });
		const second = await searchWeb(config, "cached query", 3, { cache, fetchImpl });
		assert.equal(calls, 1);
		assert.deepEqual(second, first);

		const files = readdirSync(dir);
		assert.equal(files.length, 1);
		const raw = readFileSync(join(dir, files[0]!), "utf8");
		const saved = JSON.parse(raw) as {
			request: { endpoint: string; query: string; count: number; need_content: boolean };
			response: { results: Array<{ title: string }> };
		};
		assert.deepEqual(saved.request, {
			endpoint: config.endpoint,
			query: "cached query",
			count: 3,
			need_content: false,
		});
		assert.equal(saved.response.results[0]?.title, "Cached");
		assert.equal(raw.includes("test-secret"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("keeps cached searches indefinitely", async () => {
	const dir = mkdtempSync(join(tmpdir(), "web-search-retain-"));
	try {
		const cache = new SearchCache(dir);
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls += 1;
			return jsonResponse({
				results: [{ title: "Kept", url: "https://example.com/kept", snippet: "kept snippet" }],
			});
		};

		const first = await searchWeb(config, "kept query", 3, { cache, fetchImpl });
		const file = join(dir, readdirSync(dir)[0]!);
		const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		saved.createdAt = 0;
		writeFileSync(file, JSON.stringify(saved));

		const second = await searchWeb(config, "kept query", 3, { cache, fetchImpl });
		assert.equal(calls, 1);
		assert.deepEqual(second, first);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).expiresAt, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("times out a stalled search request", async () => {
	await assert.rejects(
		searchWeb(config, "hello", 8, {
			timeoutMs: 20,
			fetchImpl: (_input, init) => new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			}),
		}),
		/timed out/,
	);
});
