import { homedir } from "node:os";
import { join } from "node:path";

const ROOT_ENV = "PI_TASKS_DIR";

/** Root directory for task state and logs. Defaults to ~/.pi/cache/tasks. */
export function tasksRoot(): string {
	const override = process.env[ROOT_ENV]?.trim();
	if (override) return override;
	return join(homedir(), ".pi", "cache", "tasks");
}
