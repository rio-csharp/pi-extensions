import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { findChatContainer, installGrouping, type InstalledGrouping } from "./container.ts";
import { isToolRow } from "./grouping.ts";

const WIDGET_KEY = "compact-groups";

export default function compactGroups(pi: ExtensionAPI) {
	let tuiRef: any;
	let themeRef: Theme | undefined;
	let installed: InstalledGrouping | undefined;
	const toolStarts = new Map<string, number>();

	const runningElapsedMs = (items: readonly any[]): number => {
		let total = 0;
		const now = Date.now();
		for (const item of items) {
			if (isToolRow(item) && item.isPartial === true && typeof item.toolCallId === "string") {
				const startedAt = toolStarts.get(item.toolCallId);
				if (startedAt !== undefined) total += Math.max(0, now - startedAt);
			}
		}
		return total;
	};

	const attach = (): boolean => {
		if (!tuiRef || !themeRef) return false;
		const chat = findChatContainer(tuiRef);
		if (!chat) return false;
		if (installed && installed.chat === chat) return true;
		installed?.dispose();
		installed = installGrouping(chat, {
			requestRender: () => {
				try {
					tuiRef?.requestRender?.();
				} catch {
					// The renderer may be between teardown and remount; ignore.
				}
			},
			getTheme: () => themeRef as Theme,
			getRunningElapsedMs: runningElapsedMs,
		});
		try {
			tuiRef?.requestRender?.();
		} catch {
			// Ignore renderer teardown races.
		}
		return true;
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		themeRef = ctx.ui.theme;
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
						installed?.dispose();
						installed = undefined;
					},
				};
			},
			{ placement: "belowEditor" },
		);
	});

	pi.on("tool_execution_start", (event) => {
		if (event.parentToolCallId) return;
		toolStarts.set(event.toolCallId, Date.now());
	});

	pi.on("tool_execution_end", (event) => {
		if (event.parentToolCallId) return;
		toolStarts.delete(event.toolCallId);
	});

	pi.on("session_shutdown", () => {
		installed?.dispose();
		installed = undefined;
		tuiRef = undefined;
		toolStarts.clear();
	});
}
