import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseEndpoint, type WebFetchConfig } from "./config.ts";
import { sanitizeDocumentText, sanitizeMessage, sanitizeText } from "./text.ts";

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_URL_LENGTH = 8192;

export interface FetchOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
	cache?: FetchCache;
	/** Bypass a cached page and request fresh content; the new response replaces the cache entry. */
	refresh?: boolean;
}

export interface FetchedPage {
	url: string;
	title: string;
	content: string;
	fromCache: boolean;
	cachedAt?: number;
}

export interface FetchCacheHit {
	response: unknown;
	createdAt: number;
	expiresAt: number;
}

interface CacheFile {
	version: 1;
	createdAt: number;
	expiresAt: number;
	request: { endpoint: string; url: string };
	response: unknown;
}

/** Disk cache of complete requests/responses under ~/.pi/agent/tmp/web-fetch. */
export class FetchCache {
	private readonly cacheDir: string;
	private readonly ttlMs: number;

	constructor(cacheDir = join(getAgentDir(), "tmp", "web-fetch"), ttlMs = 30 * 60_000) {
		this.cacheDir = cacheDir;
		this.ttlMs = ttlMs;
	}

	private filePath(key: string): string {
		return join(this.cacheDir, `${createHash("sha256").update(key).digest("hex")}.json`);
	}

	async get(key: string): Promise<FetchCacheHit | undefined> {
		const file = this.filePath(key);
		try {
			const raw = await readFile(file, "utf8");
			const entry = JSON.parse(raw) as { createdAt?: unknown; expiresAt?: unknown; response?: unknown };
			if (
				typeof entry.createdAt !== "number" ||
				typeof entry.expiresAt !== "number" ||
				entry.expiresAt <= Date.now()
			) {
				await unlink(file).catch(() => {});
				return undefined;
			}
			return { response: entry.response, createdAt: entry.createdAt, expiresAt: entry.expiresAt };
		} catch {
			return undefined;
		}
	}

	async set(key: string, request: CacheFile["request"], response: unknown): Promise<void> {
		try {
			await mkdir(this.cacheDir, { recursive: true });
			const now = Date.now();
			const entry: CacheFile = { version: 1, createdAt: now, expiresAt: now + this.ttlMs, request, response };
			await writeFile(this.filePath(key), JSON.stringify(entry), { encoding: "utf8", mode: 0o600 });
		} catch {
			// The cache is best-effort; a write failure must not break fetch.
		}
	}

	async prune(): Promise<void> {
		try {
			const files = await readdir(this.cacheDir, { withFileTypes: true });
			const now = Date.now();
			await Promise.all(files
				.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
				.map(async (entry) => {
					const file = join(this.cacheDir, entry.name);
					try {
						// Cache files are rewritten on creation, so mtime is enough to expire them without parsing huge bodies.
						const info = await stat(file);
						if (now - info.mtimeMs > this.ttlMs) await unlink(file).catch(() => {});
					} catch {
						// Concurrent removal or unreadable entries are harmless.
					}
				}));
		} catch {
			// Missing or unreadable cache directory is not an error.
		}
	}
}

export function normalizeFetchUrl(value: string): string {
	let raw = value.trim().replace(/^@/, "");
	if (!raw) throw new Error("The URL is invalid or empty");
	const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+(?:[/?#]|$)/i.test(raw);
	if (!hasScheme) raw = `https://${raw}`;
	if (raw.length > MAX_URL_LENGTH || /[\0-\x1f\x7f]/.test(raw)) {
		throw new Error("The URL is invalid or too long");
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error("The URL is invalid");
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
		throw new Error("Only HTTP and HTTPS URLs are supported");
	}
	if (url.username || url.password) throw new Error("URLs containing credentials are not allowed");
	const normalized = url.toString();
	if (normalized.length > MAX_URL_LENGTH) throw new Error("The URL is invalid or too long");
	return normalized;
}

function extractErrorMessage(body: string): string | undefined {
	try {
		const data = JSON.parse(body) as { error?: { message?: unknown } };
		return typeof data.error?.message === "string" ? data.error.message : undefined;
	} catch {
		return undefined;
	}
}

async function readBodyText(response: Response, maxBytes: number): Promise<string> {
	const declaredLength = response.headers.get("content-length");
	if (declaredLength && Number(declaredLength) > maxBytes) {
		await response.body?.cancel();
		throw new Error("DeepSeek fetch response exceeded the size limit");
	}
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error("DeepSeek fetch response exceeded the size limit");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parsePageResponse(value: unknown): { title: string; content: string } | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as { title?: unknown; content?: unknown };
	if (typeof record.content !== "string" || record.content.trim().length === 0) return undefined;
	return {
		title: typeof record.title === "string" ? sanitizeText(record.title) : "",
		content: sanitizeDocumentText(record.content),
	};
}

export async function fetchPage(
	config: WebFetchConfig,
	inputUrl: string,
	options: FetchOptions = {},
): Promise<FetchedPage> {
	const endpoint = parseEndpoint(config.endpoint);
	if (!endpoint) throw new Error("Fetch endpoint must be an HTTPS URL without credentials or a fragment");
	const url = normalizeFetchUrl(inputUrl);
	const request = { endpoint, url };
	const cacheKey = JSON.stringify([endpoint, url]);

	const cached = options.refresh ? undefined : await options.cache?.get(cacheKey);
	if (cached) {
		const cachedPage = parsePageResponse(cached.response);
		if (cachedPage) return { url, ...cachedPage, fromCache: true, cachedAt: cached.createdAt };
	}

	if (!config.apiKey) {
		throw new Error("DeepSeek API key is not configured. Set web-fetch.json apiKey or DEEPSEEK_API_KEY.");
	}

	const fetchImpl = options.fetchImpl ?? fetch;
	const timeoutController = new AbortController();
	const timer = setTimeout(() => timeoutController.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
	timer.unref?.();
	const signal = options.signal ? AbortSignal.any([options.signal, timeoutController.signal]) : timeoutController.signal;

	try {
		const response = await fetchImpl(endpoint, {
			method: "POST",
			redirect: "manual",
			headers: {
				Authorization: `Bearer ${config.apiKey}`,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({ url }),
			signal,
		});
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			throw new Error("DeepSeek fetch endpoint returned a redirect");
		}
		const body = await readBodyText(response, MAX_RESPONSE_BYTES);
		if (!response.ok) {
			const detail = extractErrorMessage(body);
			throw new Error(`DeepSeek fetch failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
		}
		let payload: unknown;
		try {
			payload = JSON.parse(body);
		} catch {
			throw new Error("DeepSeek fetch returned invalid JSON");
		}
		if (!payload || typeof payload !== "object") throw new Error("DeepSeek fetch returned an invalid response");
		const record = payload as { title?: unknown; content?: unknown; error?: { message?: unknown } };
		if (record.error) {
			const message = typeof record.error.message === "string" ? record.error.message : "unknown error";
			throw new Error(`DeepSeek fetch failed: ${message}`);
		}
		const page = parsePageResponse(payload);
		if (!page) throw new Error("DeepSeek fetch returned no content");
		await options.cache?.set(cacheKey, request, payload);
		return { url, ...page, fromCache: false };
	} catch (error) {
		if (options.signal?.aborted) throw error;
		if (timeoutController.signal.aborted) throw new Error("Fetch request timed out");
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(sanitizeMessage(message, [config.apiKey]));
	} finally {
		clearTimeout(timer);
	}
}
