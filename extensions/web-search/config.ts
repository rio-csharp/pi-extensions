import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const WEB_SEARCH_CONFIG_FILE = "web-search.json";
export const DEFAULT_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
export const DEFAULT_LIMIT = 8;
export const MAX_LIMIT = 50;
export const MAX_QUERY_CHARS = 128;

export interface WebSearchConfig {
	endpoint: string;
	apiKey?: string;
	warnings: string[];
}

export function parseEndpoint(value: unknown): string | undefined {
	if (typeof value !== "string" || value.trim() === "") return undefined;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== "https:" || url.username || url.password || url.hash) return undefined;
		return url.toString();
	} catch {
		return undefined;
	}
}

function expandEnvRef(value: string): string | undefined {
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const expanded = trimmed.startsWith("$") ? process.env[trimmed.slice(1)] : trimmed;
	const key = expanded?.trim();
	if (!key || /[\0-\x1f\x7f]/.test(key)) return undefined;
	return key;
}

function defaultApiKey(): string | undefined {
	for (const name of ["DEEPSEEK_API_KEY", "DeepSeek_API_Key"]) {
		const key = expandEnvRef(process.env[name] ?? "");
		if (key) return key;
	}
	return undefined;
}

export function loadWebSearchConfig(agentDir = getAgentDir()): WebSearchConfig {
	const warnings: string[] = [];
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(join(agentDir, WEB_SEARCH_CONFIG_FILE), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { endpoint: DEFAULT_ENDPOINT, apiKey: defaultApiKey(), warnings };
		}
		return {
			endpoint: DEFAULT_ENDPOINT,
			apiKey: defaultApiKey(),
			warnings: [`${WEB_SEARCH_CONFIG_FILE}: not valid JSON, using defaults.`],
		};
	}

	const record = raw && typeof raw === "object" ? raw as { endpoint?: unknown; apiKey?: unknown } : {};
	const endpoint = record.endpoint === undefined ? DEFAULT_ENDPOINT : parseEndpoint(record.endpoint);
	if (!endpoint) {
		warnings.push(`${WEB_SEARCH_CONFIG_FILE}: endpoint must be an https URL without credentials or a fragment, using default.`);
	}

	let apiKey: string | undefined;
	if (record.apiKey === undefined) {
		apiKey = defaultApiKey();
	} else if (typeof record.apiKey !== "string" || record.apiKey.trim() === "") {
		warnings.push(`${WEB_SEARCH_CONFIG_FILE}: apiKey must be a non-empty string.`);
	} else {
		apiKey = expandEnvRef(record.apiKey);
		if (!apiKey) warnings.push(`${WEB_SEARCH_CONFIG_FILE}: apiKey reference is unset or contains control characters.`);
	}

	return { endpoint: endpoint ?? DEFAULT_ENDPOINT, apiKey, warnings };
}
