# background-tasks

Runs shell commands in the background from a session. The agent starts a task and keeps working. Output goes to a log file. Tasks survive `/reload` and are canceled on `/new` or exit.

## What you get

Four tools for the agent:

- `task_start` — start a command (for example `npm run dev`, `dotnet run`, a download, or a long build). Returns a task id at once; does not wait.
- `task_status` — show one task (status, exit code, pid, log path, last 20 log lines) or list all tasks in this session.
- `task_log` — read the last lines of a task log (default 100, max 2000 lines and 32k characters).
- `task_stop` — kill a task's process tree.

Plus:

- Footer rows (`footer-row-background-task-<id>`) for every running task: `1: <title scrolls> · <id> · <elapsed>`, updated every second. Up to 5 rows; more collapse into `… N more tasks running`. The title sits between zero-width markers so footers that support `footer-row-` scroll only the title and keep the tail fixed.
- A compact timeline row for the completion message: `[HH:MM:SS] ✓ background task completed · <title> · <id> · <elapsed>` (expand the message to read the command and last output).
- When `compact-tool-ui` is also loaded, the four task tools render as compact rows there (`[HH:MM:SS] ✓ task_log · 0.1s ▸ bf8b7a9e`), expandable to the full output.
- A one-time notice to the user and to the agent when a task ends (completed, failed, or lost).
- `/tasks` — list the tasks in this session with their log paths.

## Logs and state

Everything lives under `~/.pi/cache/tasks/<id>/`:

| File | Contents |
| --- | --- |
| `meta.json` | id, title, command, cwd, pid, start time, session id, status, exit code, end time |
| `output.log` | stdout and stderr together, appended forever (no size limit) |
| `exit.code` | exit code written by the wrapper script when the command ends |
| `run.sh` / `run.cmd` | the wrapper script that runs the command |

The wrapper writes `exit.code` next to itself: `$(pwd)/exit.code` on POSIX and `%~dp0exit.code` on Windows, so no absolute path is embedded in the script.

The log file has no size limit and tasks have no maximum run time. The tool output is still bounded: `task_status` returns the last 20 lines and `task_log` returns at most 2000 lines / 32k characters from the end. Use the `read` tool on the log path for older output.

Text returned to the model is sanitized: terminal escape sequences, invisible direction controls, and other control characters are removed, and common secret shapes (API keys, tokens, passwords, private keys, URL credentials) are redacted.

Set `PI_TASKS_DIR` to override the cache root (useful in tests).

## Lifecycle

Tasks are tied to the current session id.

- `/reload` — the old extension instance stops polling but does not kill the tasks. The new instance loads the running tasks from disk, adopts them, and keeps watching their exit codes. A task that ended during the reload gap notifies the agent right away.
- `/new`, `/resume`, `/fork`, `/quit` (any `session_shutdown` reason other than `reload`) — the tasks of the ending session are killed (the whole process tree) and marked `canceled`.
- Crash recovery — on `session_start` the manager adopts running tasks that carry the same session id and treats them as running. Tasks whose process died without an exit code are marked `lost`.

## Notes

- The wrapper script is spawned as a process group on POSIX (`detached: true`) so `task_stop` can signal the group. On Windows the wrapper is not detached (that breaks file-handle stdio), and `task_stop` uses `System32\taskkill.exe /F /T` to kill the tree. `System32\cmd.exe` is also called by absolute path, not `ComSpec`.
- Task directories are created with mode `0700`; `meta.json` and `output.log` with `0600`.
- A task's id is eight hex characters and must match `/^[0-9a-f]{8}$/`; lookups only see tasks from the current session.
- Status values: `running`, `completed` (exit 0), `failed` (non-zero exit), `canceled`, `lost`.
- The wrapper writes `exit.code` from a shell `trap` on POSIX and from `%ERRORLEVEL%` on Windows. A command that kills its own shell (`exit` on Windows, `exec` on POSIX) skips the wrapper tail and shows up as `lost`.
- On POSIX the shell is `/bin/sh`; on Windows it is `System32\cmd.exe`.
