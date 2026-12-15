import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isAbsolute, relative, resolve, sep } from "node:path";

const INLINE_KEYS = ["provider-balance", "kimi-usage", "opendesign-usage", "tps"];
const ROW_PREFIX = "footer-row-";
const ROW_MARKER = "\u200B";
const MARQUEE_GAP = "   ";
const MARQUEE_STEP = 3;
const MARQUEE_INTERVAL_MS = 500;

// Matches escape/control/bidi sequences. The capturing group keeps SGR color codes when requested.
const ESCAPE = /(?:\x1B\]|\x9D)[\s\S]*?(?:\x07|\x1B\\|\x9C|$)|(?:\x1B[P_X^]|[\x90\x98\x9E\x9F])[\s\S]*?(?:\x1B\\|\x9C|$)|(\x1B\[[0-9;]*m)|(?:\x1B\[|\x9B)[0-?]*[ -/]*[@-~]|(?:\x1B\[|\x9B)[0-?]*[ -/]*$|\x1B[ -/]*[@-~]|[\x00-\x1F\x7F-\x9F]|[\u061C\u200E\u200F\u202A-\u202E\u2066-\u206F]/g;
const CONTROL_CHARACTER = /[\x00-\x1F\x7F-\x9F]/;

type StatusEntry = [key: string, text: string];
const compareStatusKey = (a: StatusEntry, b: StatusEntry) => a[0].localeCompare(b[0]);

/** `lineWidth` lets callers that already measured the line avoid rescanning ANSI. */
export function marqueeWindow(line: string, width: number, offset: number, lineWidth = visibleWidth(line)): string {
	if (width <= 0) return "";
	if (lineWidth <= width) return line;

	const period = lineWidth + MARQUEE_GAP.length;
	const start = ((offset % period) + period) % period;
	return sliceByColumn(line + MARQUEE_GAP + line + MARQUEE_GAP, start, width, true);
}

export function renderDedicatedRow(line: string, width: number, offset: number): { text: string; scrolling: boolean } {
	const parts = line.split(ROW_MARKER);
	if (parts.length === 1) {
		const lineWidth = visibleWidth(line);
		return lineWidth <= width
			? { text: line, scrolling: false }
			: { text: marqueeWindow(line, width, offset, lineWidth), scrolling: true };
	}

	// One marker: fixed tail only. Two or more markers: fixed head, scrolling body, fixed tail.
	const fixedHead = parts.length > 2 ? parts[0]! : "";
	const scrollBody = parts.length > 2 ? parts[1]! : parts[0]!;
	const fixedTail = parts.length > 2 ? parts.slice(2).join(ROW_MARKER) : parts[1]!;

	const availableWidth = width - visibleWidth(fixedHead) - visibleWidth(fixedTail);
	if (availableWidth <= 0) {
		return { text: truncateToWidth(parts.join(""), width, ""), scrolling: false };
	}

	const bodyWidth = visibleWidth(scrollBody);
	if (bodyWidth <= availableWidth) {
		return { text: fixedHead + scrollBody + fixedTail, scrolling: false };
	}

	const slice = marqueeWindow(scrollBody, availableWidth, offset, bodyWidth);
	const padding = " ".repeat(Math.max(0, availableWidth - visibleWidth(slice)));
	return { text: fixedHead + slice + padding + fixedTail, scrolling: true };
}

/** Sanitizes untrusted text; preserves SGR colors only when `keepSgr` is true. */
function sanitize(text: string, maxLength = 48, keepSgr = false): string {
	const clean = text
		.replace(ESCAPE, (match, sgr?: string) => {
			if (keepSgr && sgr) return sgr;
			return match.length === 1 && CONTROL_CHARACTER.test(match) ? " " : "";
		})
		.replace(/\s+/g, " ")
		.trim();
	return clean.length <= maxLength ? clean : Array.from(clean).slice(0, maxLength).join("");
}

const sanitizeStatus = (text: string) => sanitize(text, Infinity, true);

function formatTokens(count: number): string {
	if (count < 1000) return `${count}`;
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 995_000) return `${Math.round(count / 1000)}k`;
	return count < 9_950_000 ? `${(count / 1_000_000).toFixed(1)}M` : `${Math.round(count / 1_000_000)}M`;
}

function formatCwd(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;

	const rel = relative(resolve(home), resolve(cwd));
	const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	return inside ? (rel === "" ? "~" : `~${sep}${rel}`) : cwd;
}

function align(left: string, right: string, width: number, leftWidth: number, rightWidth: number): string {
	const padding = width - leftWidth - rightWidth;
	if (padding >= 2) return left + " ".repeat(padding) + right;

	const availableForRight = width - leftWidth - 2;
	if (availableForRight <= 0) return left;

	const truncatedRight = truncateToWidth(right, availableForRight, "");
	const pad = Math.max(0, width - leftWidth - visibleWidth(truncatedRight));
	return left + " ".repeat(pad) + truncatedRight;
}

function installFooter(ctx: ExtensionContext): void {
	ctx.ui.setFooter((tui, theme, data) => {
		const unsubscribe = data.onBranchChange(() => tui.requestRender());

		let timer: ReturnType<typeof setInterval> | undefined;
		let offset = 0;
		let lastSessionKey = "";
		let lastModel: ExtensionContext["model"];
		let contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
		let sessionName: string | undefined;

		const stopMarquee = () => {
			if (timer) clearInterval(timer);
			timer = undefined;
			offset = 0;
		};

		const startMarquee = () => {
			if (timer) return;
			timer = setInterval(() => {
				offset += MARQUEE_STEP;
				tui.requestRender();
			}, MARQUEE_INTERVAL_MS);
			timer.unref?.();
		};

		return {
			dispose() {
				unsubscribe();
				stopMarquee();
			},
			invalidate() {},
			render(width: number): string[] {
				const model = ctx.model;

				// getContextUsage() scans the whole session, so cache it until the leaf or model changes.
				const sessionKey = `${ctx.sessionManager.getSessionId()}\0${ctx.sessionManager.getLeafId()}`;
				if (sessionKey !== lastSessionKey || model !== lastModel) {
					lastSessionKey = sessionKey;
					lastModel = model;
					contextUsage = ctx.getContextUsage();
					sessionName = ctx.sessionManager.getSessionName();
				}

				const percent = contextUsage?.percent;
				const hasValidPercent =
					typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100;
				const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
				const contextText = `${hasValidPercent ? `${percent.toFixed(1)}%` : "?"}/${formatTokens(contextWindow)}`;
				const contextDisplay =
					hasValidPercent && percent > 90
						? theme.fg("error", contextText)
						: hasValidPercent && percent > 70
							? theme.fg("warning", contextText)
							: contextText;

				const branch = data.getGitBranch();
				const cwd = formatCwd(ctx.sessionManager.getCwd());
				const location = `${cwd}${branch ? ` (${branch})` : ""}${sessionName ? ` • ${sessionName}` : ""}`;

				const statuses = data.getExtensionStatuses();
				const leftParts = [location, contextDisplay];
				for (const key of INLINE_KEYS) {
					const text = statuses.get(key);
					if (text) leftParts.push(sanitizeStatus(text));
				}

				let left = leftParts.join(" · ");
				let leftWidth = visibleWidth(left);
				if (leftWidth > width) {
					left = truncateToWidth(left, width, "...");
					leftWidth = visibleWidth(left);
				}

				const modelLabel = model ? sanitize(model.name?.trim() || model.id, 96) || "unnamed-model" : "no-model";
				const thinkingLevel = ctx.thinkingLevel || "off";
				let right = model?.reasoning
					? `${modelLabel} • ${thinkingLevel === "off" ? "thinking off" : thinkingLevel}`
					: modelLabel;
				let rightWidth = visibleWidth(right);

				if (model && data.getAvailableProviderCount() > 1) {
					const displayName = ctx.modelRegistry?.getProviderDisplayName(model.provider) || model.provider;
					const provider = sanitize(displayName) || "unknown-provider";
					const withProvider = `(${provider}) ${right}`;
					const withProviderWidth = visibleWidth(withProvider);
					if (leftWidth + 2 + withProviderWidth <= width) {
						right = withProvider;
						rightWidth = withProviderWidth;
					}
				}

				const line = align(left, right, width, leftWidth, rightWidth);
				const lines = [theme.fg("dim", left) + theme.fg("dim", line.slice(left.length))];

				const rows: StatusEntry[] = [];
				const otherStatuses: StatusEntry[] = [];
				for (const [key, text] of statuses) {
					if (INLINE_KEYS.includes(key)) continue;
					const entry: StatusEntry = [key, sanitizeStatus(text)];
					if (key.startsWith(ROW_PREFIX)) rows.push(entry);
					else otherStatuses.push(entry);
				}
				rows.sort(compareStatusKey);
				otherStatuses.sort(compareStatusKey);

				if (otherStatuses.length > 0) {
					const otherLine = otherStatuses.map(([, text]) => text).join(" ");
					lines.push(truncateToWidth(otherLine, width, theme.fg("dim", "...")));
				}

				let scrolling = false;
				for (const [, text] of rows) {
					const rendered = renderDedicatedRow(text, width, offset);
					scrolling ||= rendered.scrolling;
					lines.push(rendered.text);
				}

				if (scrolling) startMarquee();
				else stopMarquee();
				return lines;
			},
		};
	});
}

export default function (pi: ExtensionAPI) {
	let installed = false;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		installFooter(ctx);
		installed = true;
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (!installed) return;
		if (ctx.hasUI) ctx.ui.setFooter(undefined);
		installed = false;
	});
}
