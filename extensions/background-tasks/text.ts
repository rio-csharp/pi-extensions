// Log output is untrusted text: it can carry terminal escapes, invisible
// direction controls, and secrets printed by the command.
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ESC = /\x1b[@-Z\\-_]/g;
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function sanitizeOutput(value: string): string {
	return value
		.replace(/\r\n?/g, "\n")
		.replace(OSC, "")
		.replace(CSI, "")
		.replace(ESC, "")
		.replace(BIDI, "")
		.replace(CONTROL, "")
		.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "<private key redacted>")
		.replace(/(\b(?:proxy-)?authorization\s*:\s*(?:bearer|basic)\s+)[^\s,;]+/gi, "$1<redacted>")
		.replace(
			/((?:["']?)(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|secret|password|passwd|credential|cookie|signature)(?:["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
			"$1<redacted>",
		)
		.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "<redacted>")
		.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "<jwt redacted>")
		.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1<credentials redacted>@");
}

/** Sanitized single-line text for titles, commands and status lines. */
export function oneLine(value: string): string {
	return sanitizeOutput(value).replace(/\s+/g, " ").trim();
}

/** Keep the last `maxChars` UTF-16 code units without splitting a surrogate pair. */
export function clipTail(value: string, maxChars: number): { text: string; truncated: boolean } {
	if (value.length <= maxChars) return { text: value, truncated: false };
	let start = value.length - maxChars;
	const code = value.charCodeAt(start);
	if (code >= 0xdc00 && code <= 0xdfff) start += 1;
	return { text: value.slice(start), truncated: true };
}
