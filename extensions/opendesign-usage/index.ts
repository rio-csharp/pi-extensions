import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "opendesign-usage";
const CONFIG_PATH = join(
	process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
	"opendesign-usage.json",
);
const DEFAULT_API_URL = "https://amr-api.open-design.ai";
const DEFAULT_PROVIDERS = ["opendesign"];
const DEFAULT_REFRESH_MS = 5 * 60_000;
const MIN_REFRESH_MS = 30_000;
const AGENT_END_THROTTLE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;

interface UsageConfig {
	controlKey: string;
	apiUrl: string;
	providers: Set<string>;
	workspaceId?: string;
	refreshIntervalMs: number;
}

interface WorkspaceCurrent {
	activeWorkspaceId?: unknown;
	workspaceId?: unknown;
}

interface Preflight {
	codingPlan?: {
		windows?: unknown;
	};
}

interface UsageSession {
	ctx: ExtensionContext;
	manager: ExtensionContext["sessionManager"];
	config?: UsageConfig;
	cachedWorkspaceId?: string;
	lastAgentEndRefresh: number;
	pending?: { controller: AbortController; promise: Promise<void> };
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return value.trim() || undefined;
}

/** Literal, or `$ENV_VAR`; a leading `!command` is never executed by this probe. */
function resolveSecret(value: unknown): string | undefined {
	if (typeof value !== "string" || value.startsWith("!")) return undefined;
	const text = value.startsWith("$") ? process.env[value.slice(1)] : value;
	return text?.trim() || undefined;
}

function resolveApiUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== "https:") return undefined;
		url.search = "";
		url.hash = "";
		return url.toString().replace(/\/$/, "");
	} catch {
		return undefined;
	}
}

function resolveProviders(value: unknown): Set<string> {
	const configured = Array.isArray(value)
		? value
			.filter((item): item is string => typeof item === "string")
			.map(id => id.trim())
			.filter(Boolean)
		: [];
	return new Set(configured.length > 0 ? configured : DEFAULT_PROVIDERS);
}

function resolveRefreshInterval(value: unknown): number {
	const ms = Number(value);
	return Number.isFinite(ms) && ms >= MIN_REFRESH_MS ? ms : DEFAULT_REFRESH_MS;
}

async function loadConfig(): Promise<UsageConfig | undefined> {
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
	} catch {
		raw = undefined;
	}
	// A missing/invalid file is not fatal: the environment can still supply the key.
	const file = isObject(raw) ? raw : {};
	const controlKey =
		resolveSecret(file.controlKey) ?? resolveSecret(process.env.OPENDESIGN_CONTROL_KEY);
	if (!controlKey) return undefined;
	const apiUrl =
		resolveApiUrl(file.apiUrl) ??
		resolveApiUrl(process.env.OPENDESIGN_API_URL) ??
		DEFAULT_API_URL;
	return {
		controlKey,
		apiUrl,
		providers: resolveProviders(file.providers),
		workspaceId: nonEmptyString(file.workspaceId),
		refreshIntervalMs: resolveRefreshInterval(file.refreshIntervalMs),
	};
}

async function fetchJson<T>(path: string, config: UsageConfig, signal: AbortSignal): Promise<T | undefined> {
	if (signal.aborted) return undefined;
	try {
		const response = await fetch(`${config.apiUrl}${path}`, {
			headers: { Accept: "application/json", Authorization: `Bearer ${config.controlKey}` },
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
		});
		if (!response.ok) return undefined;
		return (await response.json()) as T;
	} catch {
		return undefined;
	}
}

/** Remaining share of a quota window, clamped to 0–100. */
function remainingPercent(remaining: unknown, limit: unknown): number | undefined {
	const remainingCredits = Number(remaining);
	const limitCredits = Number(limit);
	if (
		!Number.isFinite(remainingCredits) ||
		!Number.isFinite(limitCredits) ||
		limitCredits <= 0 ||
		remainingCredits < 0
	) {
		return undefined;
	}
	return Math.min(100, Math.max(0, Math.round((remainingCredits / limitCredits) * 100)));
}

function formatWindowLabel(durationSeconds: unknown): string | undefined {
	const seconds = Number(durationSeconds);
	if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
	const hours = seconds / 3600;
	if (Number.isInteger(hours)) {
		return hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
	}
	const minutes = Math.round(seconds / 60);
	return minutes > 0 ? `${minutes}m` : undefined;
}

function clearStatus(ctx: ExtensionContext): void {
	if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
}

function sameConfig(a: UsageConfig | undefined, b: UsageConfig | undefined): boolean {
	if (!a || !b) return a === b;
	return (
		a.controlKey === b.controlKey &&
		a.apiUrl === b.apiUrl &&
		a.workspaceId === b.workspaceId &&
		a.refreshIntervalMs === b.refreshIntervalMs &&
		a.providers.size === b.providers.size &&
		[...a.providers].every(id => b.providers.has(id))
	);
}

function matchesModel(ctx: ExtensionContext, provider: string | undefined, modelId: string | undefined): boolean {
	return ctx.model?.provider === provider && ctx.model?.id === modelId;
}

async function resolveWorkspaceId(
	session: UsageSession,
	config: UsageConfig,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (config.workspaceId) return config.workspaceId;
	if (session.cachedWorkspaceId) return session.cachedWorkspaceId;
	const current = await fetchJson<WorkspaceCurrent>("/api/v1/workspaces/current", config, signal);
	if (signal.aborted) return undefined;
	const workspaceId =
		nonEmptyString(current?.activeWorkspaceId) ?? nonEmptyString(current?.workspaceId);
	if (workspaceId) session.cachedWorkspaceId = workspaceId;
	return workspaceId;
}

async function poll(session: UsageSession, signal: AbortSignal): Promise<void> {
	const ctx = session.ctx;
	if (!ctx.hasUI) return;
	const provider = ctx.model?.provider;
	const modelId = ctx.model?.id;
	const config = await loadConfig();
	if (signal.aborted || !matchesModel(ctx, provider, modelId)) return;
	if (!sameConfig(session.config, config)) session.cachedWorkspaceId = undefined;
	session.config = config;
	if (!config || !provider || !config.providers.has(provider)) {
		clearStatus(ctx);
		return;
	}

	const workspaceId = await resolveWorkspaceId(session, config, signal);
	if (signal.aborted || !workspaceId) return;
	const query = modelId ? `?modelId=${encodeURIComponent(modelId)}` : "";
	const preflight = await fetchJson<Preflight>(
		`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/preflight${query}`,
		config,
		signal,
	);
	if (signal.aborted || !matchesModel(ctx, provider, modelId)) return;
	if (!preflight) {
		// A cached workspace that no longer answers (moved/deleted) should be re-resolved next time.
		if (!config.workspaceId) session.cachedWorkspaceId = undefined;
		return;
	}

	const rawWindows = preflight.codingPlan?.windows;
	const windows: unknown[] = Array.isArray(rawWindows) ? rawWindows : [];
	const parts: Array<{ seconds: number; text: string }> = [];
	let worstPercent = 100;
	for (const window of windows) {
		if (!isObject(window)) continue;
		const label = formatWindowLabel(window.durationSeconds);
		const percent = remainingPercent(window.remainingCredits, window.limitCredits);
		if (!label || percent === undefined) continue;
		parts.push({ seconds: Number(window.durationSeconds), text: `${label}:${percent}%` });
		worstPercent = Math.min(worstPercent, percent);
	}
	if (parts.length === 0) {
		clearStatus(ctx);
		return;
	}
	parts.sort((a, b) => a.seconds - b.seconds);

	// A single theme span keeps the spaces inside the text; the footer sanitizer trims
	// every plain segment, so per-window colors would strip the separators.
	const color = worstPercent <= 0 ? "error" : worstPercent <= 10 ? "warning" : "muted";
	ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(color, parts.map(part => part.text).join(" ")));
}

function refresh(session: UsageSession): Promise<void> {
	if (session.pending) return session.pending.promise;
	const controller = new AbortController();
	const promise = poll(session, controller.signal)
		// poll handles expected failures; keep unexpected ones from becoming unhandled rejections.
		.catch(() => {})
		.finally(() => {
			if (session.pending?.controller === controller) session.pending = undefined;
		});
	session.pending = { controller, promise };
	return promise;
}

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let active: UsageSession | undefined;

	function stop(): void {
		active?.pending?.controller.abort();
		active = undefined;
		clearTimeout(timer);
		timer = undefined;
	}

	async function cycle(session: UsageSession): Promise<void> {
		do {
			await refresh(session);
			// A model switch may have replaced the request while awaiting; wait for that too.
		} while (active === session && session.pending);
		if (active !== session) return;
		timer = setTimeout(() => void cycle(session), session.config?.refreshIntervalMs ?? DEFAULT_REFRESH_MS);
	}

	pi.on("session_start", (_event, ctx) => {
		stop();
		active = { ctx, manager: ctx.sessionManager, lastAgentEndRefresh: -Infinity };
		if (ctx.mode === "tui") void cycle(active);
	});

	pi.on("model_select", (event, ctx) => {
		if (!active || active.manager !== ctx.sessionManager) return;
		active.pending?.controller.abort();
		active.pending = undefined;
		active.ctx = ctx;
		const previous = event.previousModel;
		if (previous?.provider !== event.model.provider || previous?.id !== event.model.id) {
			clearStatus(ctx);
		}
		void refresh(active);
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!active || active.manager !== ctx.sessionManager || !ctx.hasUI) return;
		const now = Date.now();
		if (now - active.lastAgentEndRefresh < AGENT_END_THROTTLE_MS) return;
		active.lastAgentEndRefresh = now;
		void refresh(active);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		if (!active || active.manager !== ctx.sessionManager) return;
		stop();
		clearStatus(ctx);
	});
}
