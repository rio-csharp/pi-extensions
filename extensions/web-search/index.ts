import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createCompactRenderer } from "./compact-tool-renderer.ts";
import { DEFAULT_LIMIT, MAX_LIMIT, MAX_QUERY_CHARS, loadWebSearchConfig } from "./config.ts";
import { SearchCache, searchWeb, type SearchResultItem } from "./search.ts";
import { sanitizeMessage, sanitizeText } from "./text.ts";

export default function (pi: ExtensionAPI) {
	const cache = new SearchCache();
	const renderer = createCompactRenderer("web_search", (args) => {
		const query = typeof args.query === "string" && args.query.trim().length > 0 ? JSON.stringify(args.query) : "...";
		return args.limit === undefined ? query : `${query} · limit=${args.limit}`;
	});
	const shownWarnings = new Set<string>();

	const notifyWarnings = (ctx: ExtensionContext | undefined, warnings: string[]): void => {
		if (!ctx?.hasUI) return;
		for (const warning of warnings) {
			if (shownWarnings.has(warning)) continue;
			shownWarnings.add(warning);
			ctx.ui.notify(warning, "warning");
		}
	};

	pi.registerTool({
		name: "web_search",
		renderShell: renderer.renderShell,
		renderCall: renderer.renderCall,
		renderResult: renderer.renderResult,
		label: "Web Search",
		description:
			"Search the web via the DeepSeek Search API. Returns ranked titles, URLs, and short snippets for navigation; use web_fetch to read a selected page.",
		promptSnippet: "Search the web for documentation and sources to verify facts",
		promptGuidelines: [
			"Use web_search to find official docs/specs/RFCs when verifying version-sensitive, security, performance, or API claims.",
			"After web_search, use web_fetch to read the most authoritative result before relying on it.",
			"web_search returns navigation results only; use web_fetch to read page content.",
			"DeepSeek query operators can be written directly in query: site:example.com OR site:another.com, -site:example.com, -term, \"exact phrase\", lang:zh,en, after:2025-01-01, before:2026-06-01; combine operators with spaces.",
		],
		parameters: Type.Object({
			query: Type.String({
				minLength: 1,
				maxLength: MAX_QUERY_CHARS,
				description:
					"Search query (1-128 characters). Supports site:example.com, -site:example.com, -term, \"exact phrase\", lang:zh,en, after:2025-01-01, before:2026-06-01; combine operators with spaces.",
			}),
			limit: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: MAX_LIMIT,
					description: `Max results (default ${DEFAULT_LIMIT})`,
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const query = typeof params.query === "string" ? params.query.trim() : "";
			const queryLength = Array.from(query).length;
			if (queryLength === 0 || queryLength > MAX_QUERY_CHARS) {
				throw new Error(`web_search failed: query must contain 1-${MAX_QUERY_CHARS} characters`);
			}
			const limit = params.limit ?? DEFAULT_LIMIT;
			if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
				throw new Error(`web_search failed: limit must be between 1 and ${MAX_LIMIT}`);
			}

			const config = loadWebSearchConfig();
			notifyWarnings(ctx, config.warnings);
			let results: SearchResultItem[];
			try {
				results = await searchWeb(config, query, limit, { signal, cache });
			} catch (error) {
				if (signal?.aborted) throw error;
				throw new Error(`web_search failed: ${sanitizeMessage(error instanceof Error ? error.message : String(error))}`);
			}

			if (results.length === 0) {
				return {
					content: [{ type: "text", text: `No results for: ${sanitizeText(query)}` }],
					details: { query, results: [] },
				};
			}

			const text = results
				.map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ""}`)
				.join("\n\n");
			return {
				content: [{ type: "text", text }],
				details: { query, results },
			};
		},
	});

	pi.on("session_start", () => {
		void cache.prune();
	});

	pi.on("session_shutdown", () => {
		renderer.dispose();
	});
}
