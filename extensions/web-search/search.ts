import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MAX_LIMIT, type WebSearchConfig, parseEndpoint } from "./config.ts";
import { sanitizeMessage, sanitizeText } from "./text.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_URL_LENGTH = 8192;

const TRACKING_PARAMS = new Set([
	"_ga",
	"adobe_mc",
	"fbclid",
	"gclid",
	"igshid",
	"mc_cid",
	"mc_eid",
	"mkt_tok",
	"msclkid",
	"yclid",
]);

export interface SearchResultItem {
	title: string;
	url: string;
	snippet: string;
}

export interface SearchOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
	cache?: SearchCache;
}

interface CacheFile {
	version: 1;
	createdAt: number;
	expiresAt: number;
	request: { endpoint: string; query: string; count: number; need_content: false };
	response: unknown;
}

/** Disk cache of complete requests/responses under ~/.pi/agent/tmp/web-search. */
export class SearchCache {
	private readonly cacheDir: string;
	private readonly ttlMs: number;

	constructor(cacheDir = join(getAgentDir(), "tmp", "web-search"), ttlMs = 30 * 60_000) {
		this.cacheDir = cacheDir;
		this.ttlMs = ttlMs;
	}

	private filePath(key: string): string {
		return join(this.cacheDir, `${createHash("sha256").update(key).digest("hex")}.json`);
	}

	async get(key: string): Promise<unknown | undefined> {
		const file = this.filePath(key);
		try {
			const raw = await readFile(file, "utf8");
			const entry = JSON.parse(raw) as { expiresAt?: unknown; response?: unknown };
			if (typeof entry.expiresAt !== "number" || entry.expiresAt <= Date.now()) {
				await unlink(file).catch(() => {});
				return undefined;
			}
			return entry.response;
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
			// The cache is best-effort; a write failure must not break search.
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
						const raw = await readFile(file, "utf8");
						const parsed = JSON.parse(raw) as { expiresAt?: unknown };
						if (typeof parsed.expiresAt !== "number" || parsed.expiresAt <= now) await unlink(file);
					} catch {
						await unlink(file).catch(() => {});
					}
				}));
		} catch {
			// Missing or unreadable cache directory is not an error.
		}
	}
}

function isTrackingParam(name: string): boolean {
	const lower = name.toLowerCase();
	return lower.startsWith("utm_") || TRACKING_PARAMS.has(lower);
}

function cleanResultUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || /[\0-\x1f\x7f]/.test(value)) return undefined;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return undefined;
	}
	if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return undefined;
	url.hash = "";
	for (const name of Array.from(url.searchParams.keys())) {
		if (isTrackingParam(name)) url.searchParams.delete(name);
	}
	const cleaned = url.toString();
	return cleaned.length <= MAX_URL_LENGTH ? cleaned : undefined;
}

function normalizeResults(value: unknown, limit: number): SearchResultItem[] {
	if (!Array.isArray(value)) throw new Error("DeepSeek search response is missing results");
	const items: SearchResultItem[] = [];
	const seen = new Set<string>();
	for (const raw of value) {
		if (items.length >= limit) break;
		if (!raw || typeof raw !== "object") continue;
		const record = raw as { title?: unknown; url?: unknown; snippet?: unknown; summary?: unknown };
		const url = cleanResultUrl(record.url);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const title = sanitizeText(record.title) || url;
		const snippetSource = typeof record.snippet === "string" && record.snippet.trim().length > 0
			? record.snippet
			: record.summary;
		items.push({ title, url, snippet: sanitizeText(snippetSource) });
	}
	return items;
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
		throw new Error("DeepSeek search response exceeded the size limit");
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
				throw new Error("DeepSeek search response exceeded the size limit");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(merged);
}

export async function searchWeb(
	config: WebSearchConfig,
	query: string,
	count: number,
	options: SearchOptions = {},
): Promise<SearchResultItem[]> {
	const endpoint = parseEndpoint(config.endpoint);
	if (!endpoint) throw new Error("Search endpoint must be an HTTPS URL without credentials or a fragment");
	if (!config.apiKey) {
		throw new Error("DeepSeek API key is not configured. Set web-search.json apiKey or DEEPSEEK_API_KEY.");
	}
	if (!Number.isInteger(count) || count < 1 || count > MAX_LIMIT) {
		throw new Error(`count must be between 1 and ${MAX_LIMIT}`);
	}

	const request = { endpoint, query, count, need_content: false as const };
	const cacheKey = JSON.stringify([endpoint, query, count]);
	const cached = await options.cache?.get(cacheKey);
	if (cached && typeof cached === "object") {
		const cachedResults = (cached as { results?: unknown }).results;
		if (Array.isArray(cachedResults)) return normalizeResults(cachedResults, count);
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
			body: JSON.stringify({ query, count, need_content: false }),
			signal,
		});
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			throw new Error("DeepSeek search endpoint returned a redirect");
		}
		const body = await readBodyText(response, MAX_RESPONSE_BYTES);
		if (!response.ok) {
			const detail = extractErrorMessage(body);
			throw new Error(`DeepSeek search failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
		}
		let payload: unknown;
		try {
			payload = JSON.parse(body);
		} catch {
			throw new Error("DeepSeek search returned invalid JSON");
		}
		if (!payload || typeof payload !== "object") throw new Error("DeepSeek search returned an invalid response");
		const record = payload as { results?: unknown; error?: { message?: unknown } };
		if (record.error) {
			const message = typeof record.error.message === "string" ? record.error.message : "unknown error";
			throw new Error(`DeepSeek search failed: ${message}`);
		}
		if (!Array.isArray(record.results)) throw new Error("DeepSeek search response is missing results");
		await options.cache?.set(cacheKey, request, payload);
		return normalizeResults(record.results, count);
	} catch (error) {
		if (options.signal?.aborted) throw error;
		if (timeoutController.signal.aborted) throw new Error("Search request timed out");
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(sanitizeMessage(message, [config.apiKey]));
	} finally {
		clearTimeout(timer);
	}
}
