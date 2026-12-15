import type { ExtensionAPI, ModelSelectEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";

interface ModelRef {
	provider: string;
	id: string;
}

// Module-level so the cache survives the extension rebind between /new's teardown and session_start.
let cachedModel: ModelRef | undefined;

function remember(model: { provider: string; id: string } | undefined): void {
	cachedModel = model ? { provider: model.provider, id: model.id } : undefined;
}

/**
 * Carry the active model into `/new` sessions.
 *
 * pi resolves a fresh `/new` session from CLI args, the enabled-models scope,
 * or the saved startup default — never from the session being left. Cache the
 * current model whenever it changes, then apply it during the new session's
 * session_start. `/resume`, `/fork`, and `/clone` restore their own model, so
 * only `reason === "new"` restores from the cache.
 */
export default function (pi: ExtensionAPI) {
	pi.on("model_select", (event: ModelSelectEvent) => {
		remember(event.model);
	});

	pi.on("session_start", async (event: SessionStartEvent, ctx) => {
		const previous = cachedModel;
		if (event.reason === "new" && previous) {
			const same = ctx.model?.provider === previous.provider && ctx.model?.id === previous.id;
			if (!same) {
				const model = ctx.modelRegistry.find(previous.provider, previous.id);
				if (model) {
					const ok = await pi.setModel(model);
					if (!ok) {
						ctx.ui.notify(
							`Could not restore model ${previous.provider}/${previous.id}: no auth configured`,
							"error",
						);
					}
				}
			}
		}
		remember(ctx.model);
	});
}
