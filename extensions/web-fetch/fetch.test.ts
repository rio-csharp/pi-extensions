import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebFetchConfig } from "./config.ts";
import { FetchCache, fetchPage, normalizeFetchUrl } from "./fetch.ts";

const config: WebFetchConfig = {
	endpoint: "https://api.deepseek.com/v1/tools/fetch",
	apiKey: "test-secret",
	warnings: [],
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("sends a fetch request and returns normalized Markdown", async () => {
	let requestedUrl = "";
	let requestedInit: RequestInit | undefined;
	const page = await fetchPage(config, "example.com/article", {
		fetchImpl: async (url, init) => {
			requestedUrl = String(url);
			requestedInit = init;
			return jsonResponse({
				title: "  Example\r\n Title  ",
				content: "# Example\r\n\r\nBody",
			});
		},
	});

	assert.equal(requestedUrl, config.endpoint);
	assert.equal(requestedInit?.method, "POST");
	const headers = new Headers(requestedInit?.headers);
	assert.equal(headers.get("authorization"), "Bearer test-secret");
	assert.equal(headers.get("content-type"), "application/json");
	assert.deepEqual(JSON.parse(String(requestedInit?.body)), { url: "https://example.com/article" });
	assert.deepEqual(page, {
		url: "https://example.com/article",
		title: "Example Title",
		content: "# Example\n\nBody",
		fromCache: false,
	});
});

test("normalizes URL input and rejects unsafe URLs", () => {
	assert.equal(normalizeFetchUrl("@example.com/docs"), "https://example.com/docs");
	for (const bad of ["ftp://example.com/", "https://user:pass@example.com/", "https://example.com/\npath", "javascript:alert(1)"]) {
		assert.throws(() => normalizeFetchUrl(bad), /invalid|Only HTTP|credentials/);
	}
});

test("caches the complete request and response on disk", async () => {
	const dir = mkdtempSync(join(tmpdir(), "web-fetch-cache-"));
	try {
		const cache = new FetchCache(dir);
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls += 1;
			return jsonResponse({ title: "Cached", content: "Cached body" });
		};

		const first = await fetchPage(config, "https://example.com/cache", { cache, fetchImpl });
		const second = await fetchPage(config, "https://example.com/cache", { cache, fetchImpl });
		assert.equal(calls, 1);
		assert.equal(first.fromCache, false);
		assert.equal(first.cachedAt, undefined);
		assert.equal(second.fromCache, true);
		assert.equal(typeof second.cachedAt, "number");
		assert.equal(second.content, first.content);

		const files = readdirSync(dir);
		assert.equal(files.length, 1);
		const raw = readFileSync(join(dir, files[0]!), "utf8");
		const saved = JSON.parse(raw) as {
			request: { endpoint: string; url: string };
			response: { title: string; content: string };
		};
		assert.deepEqual(saved.request, {
			endpoint: config.endpoint,
			url: "https://example.com/cache",
		});
		assert.equal(saved.response.title, "Cached");
		assert.equal(saved.response.content, "Cached body");
		assert.equal(raw.includes("test-secret"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("keeps cached entries indefinitely", async () => {
	const dir = mkdtempSync(join(tmpdir(), "web-fetch-retain-"));
	try {
		const cache = new FetchCache(dir);
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls += 1;
			return jsonResponse({ title: "Kept", content: "Kept body" });
		};

		await fetchPage(config, "https://example.com/keep", { cache, fetchImpl });
		const file = join(dir, readdirSync(dir)[0]!);
		const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		saved.createdAt = 0;
		writeFileSync(file, JSON.stringify(saved));

		const again = await fetchPage(config, "https://example.com/keep", { cache, fetchImpl });
		assert.equal(calls, 1);
		assert.equal(again.fromCache, true);
		assert.equal(again.cachedAt, 0);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).expiresAt, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("refresh bypasses the cache and replaces the cached entry", async () => {
	const dir = mkdtempSync(join(tmpdir(), "web-fetch-refresh-"));
	try {
		const cache = new FetchCache(dir);
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls += 1;
			return jsonResponse({ title: `Version ${calls}`, content: `body-${calls}` });
		};

		const first = await fetchPage(config, "https://example.com/refresh", { cache, fetchImpl });
		const cached = await fetchPage(config, "https://example.com/refresh", { cache, fetchImpl });
		const refreshed = await fetchPage(config, "https://example.com/refresh", { cache, fetchImpl, refresh: true });
		const afterRefresh = await fetchPage(config, "https://example.com/refresh", { cache, fetchImpl });

		assert.equal(calls, 2);
		assert.equal(first.content, "body-1");
		assert.equal(cached.content, "body-1");
		assert.equal(cached.fromCache, true);
		assert.equal(refreshed.content, "body-2");
		assert.equal(refreshed.fromCache, false);
		assert.equal(afterRefresh.content, "body-2");
		assert.equal(afterRefresh.fromCache, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reports HTTP errors with sanitized and redacted text", async () => {
	await assert.rejects(
		fetchPage(config, "https://example.com/", {
			fetchImpl: async () => jsonResponse({ error: { message: "bad\nkey test-secret leaked" } }, 403),
		}),
		(error: Error) => {
			assert.match(error.message, /DeepSeek fetch failed \(HTTP 403\)/);
			assert.match(error.message, /\[redacted\]/);
			assert.doesNotMatch(error.message, /test-secret|\n/);
			return true;
		},
	);
});

test("rejects redirects, invalid JSON, empty content, and oversized responses", async () => {
	await assert.rejects(
		fetchPage(config, "https://example.com/", {
			fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
		}),
		/redirect/,
	);
	await assert.rejects(
		fetchPage(config, "https://example.com/", { fetchImpl: async () => new Response("not json") }),
		/invalid JSON/,
	);
	await assert.rejects(
		fetchPage(config, "https://example.com/", { fetchImpl: async () => jsonResponse({ title: "No content", content: "  " }) }),
		/no content/,
	);
	const oversized = new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
			controller.close();
		},
	}));
	await assert.rejects(
		fetchPage(config, "https://example.com/", { fetchImpl: async () => oversized }),
		/size limit/,
	);
});

test("times out a stalled fetch request", async () => {
	await assert.rejects(
		fetchPage(config, "https://example.com/", {
			timeoutMs: 20,
			fetchImpl: (_input, init) => new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			}),
		}),
		/timed out/,
	);
});
