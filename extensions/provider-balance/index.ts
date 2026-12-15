import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const STATUS_KEY = "provider-balance";
const MODELS_PATH = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "models.json");
const REQUEST_TIMEOUT_MS = 8_000;
const REFRESH_INTERVAL_MS = 5 * 60_000;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Strip `//` comments and trailing commas, matching pi's models.json parser. */
function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, match => (match[0] === '"' ? match : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? (match[0] === '"' ? match : ""));
}

async function loadProviderBaseUrl(providerId: string, modelId: string | undefined): Promise<string | undefined> {
	try {
		const text = (await readFile(MODELS_PATH, "utf8")).replace(/^\uFEFF/, "");
		const raw: unknown = JSON.parse(stripJsonComments(text));
		if (!isObject(raw) || !isObject(raw.providers)) return undefined;
		const provider = raw.providers[providerId];
		if (!isObject(provider)) return undefined;
		// Never execute a shell-command API key from a passive balance probe.
		if (typeof provider.apiKey === "string" && provider.apiKey.startsWith("!")) return undefined;
		const models = Array.isArray(provider.models) ? provider.models : [];
		const activeModel = modelId ? models.find(model => isObject(model) && model.id === modelId) : undefined;
		return (
			nonEmptyString(provider.baseUrl) ??
			(isObject(activeModel) ? nonEmptyString(activeModel.baseUrl) : undefined)
		);
	} catch {
		return undefined;
	}
}

interface ProviderAuth {
	baseUrl?: string;
	headers: Record<string, string>;
}

async function resolveProviderAuth(ctx: ExtensionContext, providerId: string): Promise<ProviderAuth | undefined> {
	const resolved = await ctx.modelRegistry.getProviderAuth(providerId);
	if (!resolved) return undefined;
	const headers: Record<string, string> = {};
	let hasAuthorization = false;
	for (const [name, value] of Object.entries(resolved.auth.headers ?? {})) {
		if (typeof value !== "string") continue;
		headers[name] = value;
		if (name.toLowerCase() === "authorization") hasAuthorization = true;
	}
	if (!hasAuthorization && resolved.auth.apiKey) {
		headers.Authorization = `Bearer ${resolved.auth.apiKey}`;
	}
	if (Object.keys(headers).length === 0) return undefined;
	return { baseUrl: resolved.auth.baseUrl, headers };
}

function clearStatus(ctx: ExtensionContext): void {
	if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
}

async function refresh(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	try {
		if (signal.aborted || !ctx.hasUI) return;
		const model = ctx.model;
		const providerId = model?.provider;
		if (!providerId) {
			clearStatus(ctx);
			return;
		}
		const providerBaseUrl = await loadProviderBaseUrl(providerId, model.id);
		if (signal.aborted || ctx.model?.provider !== providerId) return;
		if (!providerBaseUrl) {
			clearStatus(ctx);
			return;
		}
		const auth = await resolveProviderAuth(ctx, providerId);
		if (signal.aborted || ctx.model?.provider !== providerId) return;
		if (!auth) {
			clearStatus(ctx);
			return;
		}
		const url = new URL(auth.baseUrl || providerBaseUrl);
		url.pathname = `${url.pathname.replace(/\/$/, "")}/usage`;
		url.search = "";
		url.hash = "";
		const response = await fetch(url, {
			headers: auth.headers,
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
		});
		if (signal.aborted || !response.ok) return;
		const payload = (await response.json()) as { remaining?: unknown; balance?: unknown; unit?: unknown };
		if (signal.aborted || ctx.model?.provider !== providerId) return;
		const amount = Number(payload.remaining ?? payload.balance);
		if (!Number.isFinite(amount)) return;
		const unit = typeof payload.unit === "string" ? payload.unit : "USD";
		const symbol = unit === "USD" ? "$" : unit === "CNY" ? "¥" : `${unit} `;
		ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("muted", `${symbol}${amount.toFixed(2)}`));
	} catch {
		// Failed probes and contexts retired by Pi should leave the footer alone.
	}
}

interface BalanceSession {
	ctx: ExtensionContext;
	manager: ExtensionContext["sessionManager"];
	request?: AbortController;
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined;
	let active: BalanceSession | undefined;

	function stop(): void {
		active?.request?.abort();
		active = undefined;
		clearInterval(timer);
		timer = undefined;
	}

	function update(session: BalanceSession): void {
		if (active !== session) return;
		session.request?.abort();
		session.request = new AbortController();
		void refresh(session.ctx, session.request.signal);
	}

	pi.on("session_start", (_event, ctx) => {
		stop();
		const session = { ctx, manager: ctx.sessionManager };
		active = session;
		if (ctx.mode !== "tui") return;
		update(session);
		timer = setInterval(() => update(session), REFRESH_INTERVAL_MS);
	});

	pi.on("model_select", (event, ctx) => {
		if (!active || active.manager !== ctx.sessionManager) return;
		active.ctx = ctx;
		if (ctx.hasUI && event.previousModel?.provider !== event.model.provider) {
			clearStatus(ctx);
		}
		update(active);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (!active || active.manager !== ctx.sessionManager) return;
		stop();
		clearStatus(ctx);
	});
}
