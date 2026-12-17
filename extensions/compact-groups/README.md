# compact-groups

Adds one more fold layer above [compact-tool-ui](../compact-tool-ui/): all tool calls and thinking content between two visible messages become one collapsed line.

```
▸ 8 tool calls · 2 errors · 4.2s
```

- One group = a run of tool calls and thinking-only assistant messages between two visible messages (user messages or assistant text replies).
- Click the group line to open it: the compact rows (or thinking rows) appear underneath.
- Click a row to open its full view — the same behavior as `ctrl+o` / row click in `compact-tool-ui`.
- While a tool is still running, the line shows `running` and the live tool time.

Works with or without `compact-tool-ui`; rows inside groups keep whatever renderer their tool has.

## How it works

Pi has no public extension hook for grouping transcript rows. This extension gets the TUI object from a zero-height widget, finds the transcript container, and replaces its `render`/`handleMouse` methods with a grouping renderer. The container's `children` array is left untouched, so Pi's own add/remove/clear, `ctrl+o`, and thinking toggles keep working on the real components.

## Notes

- Mouse click requires fullscreen mode (Pi's default). In regular mode the mouse belongs to the terminal.
- Depends on Pi internals (container shape, component fields). If a Pi update changes those, grouping turns off gracefully; the rest of Pi keeps working.
- Do not combine with another extension that also replaces the transcript container's `render`/`handleMouse`.
