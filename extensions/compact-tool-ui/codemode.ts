import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { countOutputLines, getTextResult } from "./built-in-tools.ts";
import { createCompactRenderer, type ExpandedRenderers } from "./compact-tool-renderer.ts";

const CODEMODE_TOOL_NAME = "codemode";
const MAX_INVOCATION_CHARS = 100;
const OPTIONS_PREFIX = "// @options:";

function summarize(line: string): string {
	const text = line.startsWith(OPTIONS_PREFIX) ? line.slice(OPTIONS_PREFIX.length).trim() : line;
	return text.length > MAX_INVOCATION_CHARS ? `${text.slice(0, MAX_INVOCATION_CHARS)}...` : text;
}

function firstMeaningfulLine(code: string): { text: string; lines: number } {
	let firstLine = "";
	let lineCount = 0;
	let pendingBlank = 0;
	let start = 0;
	for (let i = 0; i <= code.length; i++) {
		const codeUnit = i < code.length ? code.charCodeAt(i) : -1;
		if (codeUnit !== -1 && codeUnit !== 13 && codeUnit !== 10) continue;
		const line = code.slice(start, i).trim();
		if (line) {
			if (!firstLine) firstLine = line;
			lineCount += pendingBlank + 1;
			pendingBlank = 0;
		} else if (firstLine) {
			pendingBlank++;
		}
		if (codeUnit === 13 && code.charCodeAt(i + 1) === 10) i++;
		start = i + 1;
	}
	return { text: firstLine, lines: lineCount };
}

export function formatCodemodeInvocation(args: Record<string, any>, theme: Theme): string {
	const raw = typeof args?.code === "string" ? args.code : "";
	const { text: firstLine, lines } = firstMeaningfulLine(raw);
	if (!firstLine) return "...";
	const suffix = lines > 1 ? theme.fg("dim", ` · ${lines} lines`) : "";
	return `${summarize(firstLine)}${suffix}`;
}

export function registerCompactCodemode(pi: ExtensionAPI): void {
	let expanded: ExpandedRenderers | undefined;

	const renderer = createCompactRenderer(CODEMODE_TOOL_NAME, formatCodemodeInvocation, {
		observeResult(result, options, state) {
			if (options.isPartial) state.outputLines = countOutputLines(getTextResult(result));
		},
		expanded: () => expanded,
	});

	pi.registerToolRenderer((toolName, next) => {
		if (toolName !== CODEMODE_TOOL_NAME) return next();
		const base = next();
		expanded = {
			renderCall: base?.renderCall as ExpandedRenderers["renderCall"],
			renderResult: base?.renderResult as ExpandedRenderers["renderResult"],
		};
		return {
			renderShell: renderer.renderShell,
			renderCall: renderer.renderCall as never,
			renderResult: renderer.renderResult as never,
		};
	});

	pi.on("session_shutdown", () => renderer.dispose());
}
