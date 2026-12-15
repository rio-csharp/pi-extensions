# provider-balance

Shows the active custom provider's balance in the footer:

```
~/project (main) · 42.3%/200k · $72.87 · (ai-pixel) gpt-6.2-sol
```

## How it works

Looks the current model's provider up in `~/.pi/agent/models.json` (pi's native custom-model config) and polls `GET {baseUrl}/usage` with the provider's resolved auth, publishing the amount via `setStatus("provider-balance")`. Built-in providers not listed in `models.json` are ignored.

Refreshes on session start, on model switches, and on a 5-minute timer.

## Notes

- Only the generic `{ "remaining": <number>, "unit": "USD" }` response shape is supported (`balance` also accepted)
- Authentication and headers come from pi's model registry (`models.json`, `auth.json`, or runtime keys); a leading `!command` apiKey in `models.json` is never executed by this probe
- Requires a footer that renders extension statuses (e.g. compact-footer)
