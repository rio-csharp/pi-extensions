import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompactBackgroundTasks } from "./background-tasks.ts";
import { registerCompactBuiltInTools } from "./built-in-tools.ts";
import { registerCompactCodemode } from "./codemode.ts";
import { registerThinkingRenderer } from "./thinking-renderer.ts";
import { registerWorkingStatus } from "./working-status.ts";

export default function compactToolUi(pi: ExtensionAPI) {
	registerCompactBuiltInTools(pi);
	registerCompactCodemode(pi);
	registerCompactBackgroundTasks(pi);
	registerThinkingRenderer(pi);
	registerWorkingStatus(pi);
}
