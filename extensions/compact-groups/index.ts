import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { findChatContainer, installGrouping, type InstalledGrouping } from "./container.ts";
import type { ToolTiming } from "./grouping.ts";

const WIDGET_KEY = "compact-groups";
const TICK_MS = 100;

export default function compactGroups(pi: ExtensionAPI) {
	let tuiRef: any;
	let themeRef: Theme | undefined;
	let installed: InstalledGrouping | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	const toolTimings = new Map<string, ToolTiming>();

	const requestRender = () => {
		try {
			tuiRef?.requestRender?.();
		} catch {
			// The renderer may be between teardown and remount; ignore.
		}
	};

	const setTicking = (running: boolean) => {
		if (running && ticker === undefined) {
			ticker = setInterval(requestRender, TICK_MS);
			(ticker as { unref?: () => void }).unref?.();
		} else if (!running && ticker !== undefined) {
			clearInterval(ticker);
			ticker = undefined;
		}
	};

	const detach = () => {
		setTicking(false);
		installed?.dispose();
		installed = undefined;
	};

	const attach = (): boolean => {
		if (!tuiRef || !themeRef) return false;
		const chat = findChatContainer(tuiRef);
		if (!chat) return false;
		if (installed && installed.chat === chat) return true;
		detach();
		installed = installGrouping(chat, {
			requestRender,
			getTheme: () => themeRef as Theme,
			getToolTimings: () => toolTimings,
			onRunningChange: setTicking,
		});
		requestRender();
		return true;
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		themeRef = ctx.ui.theme;
		toolTimings.clear();
		ctx.ui.setWidget(
			WIDGET_KEY,
			(tui, theme) => {
				tuiRef = tui;
				if (theme) themeRef = theme;
				attach();
				return {
					render: () => {
						if (!installed) attach();
						return [];
					},
					invalidate() {},
					dispose() {
						detach();
						tuiRef = undefined;
					},
				};
			},
			{ placement: "belowEditor" },
		);
	});

	pi.on("tool_execution_start", (event) => {
		if (event.parentToolCallId) return;
		toolTimings.set(event.toolCallId, { startedAt: Date.now() });
	});

	pi.on("tool_execution_end", (event) => {
		if (event.parentToolCallId) return;
		const timing = toolTimings.get(event.toolCallId);
		if (timing) timing.endedAt = Date.now();
	});

	// Aborted runs may update the tool row without firing tool_execution_end. Close any open timings.
	pi.on("agent_end", () => {
		const now = Date.now();
		for (const timing of toolTimings.values()) {
			if (timing.endedAt === undefined) timing.endedAt = now;
		}
	});

	pi.on("session_shutdown", () => {
		detach();
		tuiRef = undefined;
		toolTimings.clear();
	});
}
