import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createCompactRenderer } from "./compact-tool-renderer.ts";
import { DEFAULT_MAX_CHARS, loadWebFetchConfig } from "./config.ts";
import { FetchCache, fetchPage, type FetchedPage } from "./fetch.ts";
import { sanitizeMessage } from "./text.ts";

function formatPageSlice(page: FetchedPage, offset: number, maxChars: number) {
	const total = page.content.length;
	const start = Math.min(offset, total);
	const end = Math.min(total, start + maxChars);
	const cachedAt = page.cachedAt === undefined ? undefined : new Date(page.cachedAt).toISOString();
	const header = `${page.title ? `# ${page.title}\n` : ""}${page.url}\n${cachedAt === undefined ? "" : `[Cached at ${cachedAt}]\n`}\n`;

	let text: string;
	if (start >= total) {
		text = `${header}[Offset ${offset} is at or beyond the end of the cached content (${total} characters).]`;
	} else {
		text = header + page.content.slice(start, end);
		const source = page.fromCache ? "cached" : "fresh";
		if (end < total) {
			text += `\n\n[Showing characters ${start}-${end} of ${total} (${source}). Call web_fetch with the same url and offset=${end} to continue without re-fetching.]`;
		} else if (start > 0) {
			text += `\n\n[Showing characters ${start}-${end} of ${total} (${source}); end of content.]`;
		}
	}

	return {
		text,
		details: {
			url: page.url,
			title: page.title,
			offset,
			nextOffset: end < total ? end : undefined,
			totalChars: total,
			truncated: end < total,
			cached: page.fromCache,
			cachedAt,
		},
	};
}

export default function (pi: ExtensionAPI) {
	const cache = new FetchCache();
	const renderer = createCompactRenderer("web_fetch", (args) => {
		const url = typeof args.url === "string" && args.url.length > 0 ? JSON.stringify(args.url) : "...";
		const extras: string[] = [];
		if (args.offset !== undefined) extras.push(`offset=${args.offset}`);
		if (args.maxChars !== undefined) extras.push(`maxChars=${args.maxChars}`);
		if (args.refresh === true) extras.push("refresh=true");
		return extras.length > 0 ? `${url} · ${extras.join(" ")}` : url;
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
		name: "web_fetch",
		renderShell: renderer.renderShell,
		renderCall: renderer.renderCall,
		renderResult: renderer.renderResult,
		label: "Web Fetch",
		description:
			`Fetch a web page as Markdown via the DeepSeek Fetch API. Responses default to the first ${DEFAULT_MAX_CHARS} characters; use offset and maxChars to read more from the disk cache without fetching again. Cached responses include their cache time; set refresh=true to bypass the cache and fetch fresh content.`,
		promptSnippet: "Fetch and read a web page as Markdown text",
		promptGuidelines: [
			"Use web_fetch to read a source URL before citing it as verification.",
			`web_fetch returns at most ${DEFAULT_MAX_CHARS} characters by default. If truncated, call web_fetch again with the same url and offset set to the next character index to read more from cache without another API request.`,
			"Use maxChars to request a different chunk size; the complete page is stored in the disk cache.",
			"web_fetch uses cached content by default and labels cached responses with their cache time. Set refresh=true only when the page must be re-fetched.",
		],
		parameters: Type.Object({
			url: Type.String({
				minLength: 1,
				description: "The absolute HTTP(S) URL to fetch",
			}),
			offset: Type.Optional(
				Type.Integer({
					minimum: 0,
					description: "Character offset to start reading from (default 0)",
				}),
			),
			maxChars: Type.Optional(
				Type.Integer({
					minimum: 1,
					description: `Max characters to return (default ${DEFAULT_MAX_CHARS})`,
				}),
			),
			refresh: Type.Optional(
				Type.Boolean({
					description: "Bypass cached content and fetch fresh content from the API (default false uses cached content when available)",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const offset = params.offset ?? 0;
			const maxChars = params.maxChars ?? DEFAULT_MAX_CHARS;
			if (!Number.isInteger(offset) || offset < 0) {
				throw new Error("web_fetch failed: offset must be a non-negative integer");
			}
			if (!Number.isInteger(maxChars) || maxChars < 1) {
				throw new Error("web_fetch failed: maxChars must be a positive integer");
			}

			const refresh = params.refresh ?? false;
			if (typeof refresh !== "boolean") {
				throw new Error("web_fetch failed: refresh must be a boolean");
			}

			const config = loadWebFetchConfig();
			notifyWarnings(ctx, config.warnings);
			let page: Awaited<ReturnType<typeof fetchPage>>;
			try {
				page = await fetchPage(config, params.url, { signal, cache, refresh });
			} catch (error) {
				if (signal?.aborted) throw error;
				throw new Error(`web_fetch failed: ${sanitizeMessage(error instanceof Error ? error.message : String(error))}`);
			}

			const { text, details } = formatPageSlice(page, offset, maxChars);
			return {
				content: [{ type: "text", text }],
				details,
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
