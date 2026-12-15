import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

const STATUS_KEY = "relay-balance";
const MODELS_PATH = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "models.json");

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonemptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Strip `//` comments and trailing commas, matching pi's models.json parser. */
function stripJsonComments(input: string): string {
	return input
		.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, match => (match[0] === '"' ? match : ""))
		.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? (match[0] === '"' ? match : ""));
}

interface ModelsJsonProvider {
	baseUrl: string;
}

async function loadProvider(providerId: string, modelId: string | undefined): Promise<ModelsJsonProvider | undefined> {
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
		const baseUrl = nonemptyString(provider.baseUrl) ?? (isObject(activeModel) ? nonemptyString(activeModel.baseUrl) : undefined);
		return baseUrl ? { baseUrl } : undefined;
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
	for (const [name, value] of Object.entries(resolved.auth.headers ?? {})) {
		if (typeof value === "string") headers[name] = value;
	}
	const hasAuthorization = Object.keys(headers).some(name => name.toLowerCase() === "authorization");
	if (!hasAuthorization && resolved.auth.apiKey) {
		headers.Authorization = `Bearer ${resolved.auth.apiKey}`;
	}
	if (!resolved.auth.apiKey && Object.keys(headers).length === 0) return undefined;
	return { baseUrl: resolved.auth.baseUrl, headers };
}

async function refresh(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
	try {
		if (signal.aborted || !ctx.hasUI) return;
		const model = ctx.model;
		const providerId = model?.provider;
		if (!providerId) return ctx.ui.setStatus(STATUS_KEY, undefined);
		const provider = await loadProvider(providerId, model.id);
		if (signal.aborted || ctx.model?.provider !== providerId) return;
		if (!provider) return ctx.ui.setStatus(STATUS_KEY, undefined);
		const auth = await resolveProviderAuth(ctx, providerId);
		if (signal.aborted || ctx.model?.provider !== providerId) return;
		if (!auth) return ctx.ui.setStatus(STATUS_KEY, undefined);
		const url = new URL(auth.baseUrl ?? provider.baseUrl);
		url.pathname = `${url.pathname.replace(/\/$/, "")}/usage`;
		url.search = "";
		url.hash = "";
		const res = await fetch(url, {
			headers: auth.headers,
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
		});
		if (signal.aborted || !res.ok) return;
		const j = (await res.json()) as { remaining?: unknown; balance?: unknown; unit?: unknown };
		if (signal.aborted || ctx.model?.provider !== providerId) return;
		const amount = Number(j.remaining ?? j.balance);
		const unit = typeof j.unit === "string" ? j.unit : "USD";
		const symbol = unit === "USD" ? "$" : unit === "CNY" ? "¥" : `${unit} `;
		if (Number.isFinite(amount)) {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("muted", `${symbol}${amount.toFixed(2)}`));
		}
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
		timer = setInterval(() => update(session), 5 * 60_000);
	});

	pi.on("model_select", (event, ctx) => {
		if (!active || active.manager !== ctx.sessionManager) return;
		active.ctx = ctx;
		if (ctx.hasUI && event.previousModel?.provider !== event.model.provider) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
		update(active);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (!active || active.manager !== ctx.sessionManager) return;
		stop();
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
