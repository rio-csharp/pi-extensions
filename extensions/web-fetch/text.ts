const CONTROL_CHARACTERS = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** Collapses whitespace and trims untrusted text without arbitrary length limits. */
export function sanitizeText(value: unknown): string {
	if (typeof value !== "string") return "";
	return value.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();
}

/** Preserves Markdown layout while normalizing line endings and removing C0 controls. */
export function sanitizeDocumentText(value: unknown): string {
	if (typeof value !== "string") return "";
	return value.replace(/\r\n?/g, "\n").replace(CONTROL_CHARACTERS, "");
}

export function sanitizeMessage(value: string, secrets: readonly string[] = []): string {
	let message = value;
	for (const secret of secrets) {
		if (secret) message = message.replaceAll(secret, "[redacted]");
	}
	return sanitizeText(message);
}
