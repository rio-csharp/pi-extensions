import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PROVIDER = "kimi-coding";
const STATUS_KEY = "kimi-usage";
const USAGE_URL = "https://api.kimi.com/coding/v1/usages";
const REQUEST_TIMEOUT_MS = 8_000;
// Usage percentages move slowly (5h/weekly windows); 5 minutes is real-time enough.
const MIN_REFRESH_INTERVAL_MS = 5 * 60_000;

interface UsageWindow {
	limit?: unknown;
	remaining?: unknown;
}

interface UsageResponse {
	usage?: UsageWindow;
	limits?: Array<{ detail?: UsageWindow }>;
}

let lastFetchAt = 0;

function calculateUsedPercent(usageWindow: UsageWindow | undefined): number | null {
	if (!usageWindow) return null;
	const limit = Number(usageWindow.limit);
	const remaining = Number(usageWindow.remaining);
	if (!(limit > 0) || !(remaining >= 0)) return null;
	const usedPercent = ((limit - remaining) / limit) * 100;
	return Math.min(100, Math.max(0, Math.round(usedPercent)));
}

function formatUsage(payload: UsageResponse): string {
	const fiveHourPercent = calculateUsedPercent(payload.limits?.[0]?.detail);
	const weeklyPercent = calculateUsedPercent(payload.usage);
	const parts: string[] = [];
	if (fiveHourPercent !== null) parts.push(`5h:${fiveHourPercent}%`);
	if (weeklyPercent !== null) parts.push(`wk:${weeklyPercent}%`);
	return parts.join(" ");
}

async function refresh(ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) return;
	if (ctx.model?.provider !== PROVIDER) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		return;
	}
	try {
		const apiKey = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
		if (!apiKey) return;
		const response = await fetch(USAGE_URL, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (!response.ok) return;
		const status = formatUsage((await response.json()) as UsageResponse);
		lastFetchAt = Date.now();
		// The model may have switched while the request was in flight.
		if (status && ctx.model?.provider === PROVIDER) {
			ctx.ui.setStatus(STATUS_KEY, status);
		}
	} catch {
		// Usage is optional UI; leave the last value on network or auth errors.
	}
}

function refreshThrottled(ctx: ExtensionContext): void {
	if (Date.now() - lastFetchAt < MIN_REFRESH_INTERVAL_MS) return;
	void refresh(ctx);
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => void refresh(ctx));
	pi.on("model_select", (_event, ctx) => void refresh(ctx));
	pi.on("agent_end", (_event, ctx) => refreshThrottled(ctx));
}
