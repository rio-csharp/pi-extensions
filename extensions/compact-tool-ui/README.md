# compact-tool-ui

Compacts the conversation rendering of pi's tools and adds live activity feedback:

- **built-in-tools** — overrides the default renderers for tools like `read`/`bash`/`edit` into compact single-line rows; longer commands end with `...` and line breaks are hidden
- **codemode** — the same treatment for `codemode`: one line with the script's first meaningful line and its line count, instead of the whole script
- **background-tasks** — the same treatment for the `background-tasks` extension's `task_start`, `task_status`, `task_log`, and `task_stop` tools (the extension itself stays independent; this only applies when both are loaded)
- **thinking-renderer** — rolling display of the model's thinking output
- **working-status** — a live status line while the agent is working

## Expand and collapse

Every compact row still honours pi's expand toggle (`ctrl+o`, or left-clicking the row). A row that has more to show carries a `▸` before its content; expanded rows keep the same header line (now with `▾`) and print the original renderer underneath, so a `read` shows the file, an `edit` shows the diff, a `bash` row shows its output, and `codemode` shows the script, its nested tool calls, the model cost, and the script output. Rows with nothing to expand carry no glyph.

Thinking follows the same visual language, but through pi's own mechanism: with `hideThinkingBlock` enabled, a finished thinking run collapses into one `▸ thinking` line that expands on click to the full thinking text. While thinking streams, the visible thinking block is shown as a single rolling line; once the message finishes, the visible block shows the full thinking text. Nothing is removed from the session: the transformer is display-only.

## Notes

- No configuration
- Overrides built-in tool renderers, so don't combine with other extensions that re-render the same built-in tools
- `codemode` uses `registerToolRenderer`, so it replaces only the renderers and leaves the runtime's own tool implementation untouched
