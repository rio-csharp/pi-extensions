# web-fetch

Adds the `web_fetch` tool, backed by the DeepSeek Fetch API. It returns cleaned Markdown text and stores the complete request/response in a local disk cache so reading more of a page does not require another fetch.

## Configure

Create `~/.pi/agent/web-fetch.json`:

```json
{
  "endpoint": "https://api.deepseek.com/v1/tools/fetch",
  "apiKey": "$DEEPSEEK_API_KEY"
}
```

- `endpoint` is optional and defaults to `https://api.deepseek.com/v1/tools/fetch`. It must be HTTPS without embedded credentials or a fragment.
- `apiKey` may be a literal key or a `$ENV_VAR` reference. If omitted, the extension falls back to `DEEPSEEK_API_KEY` or `DeepSeek_API_Key`.
- Without a config file, the endpoint and API key defaults above are used.

## Parameters

- `url` — absolute HTTP(S) URL to fetch; missing `https://` is added automatically
- `offset` — character offset to start reading from (default 0)
- `maxChars` — maximum characters to return (default 10,000; no hard upper limit)
- `refresh` — bypass cached content and re-fetch fresh content (default `false`); the fresh response replaces the cache entry

## Behaviour

- Calls `POST {endpoint}` with `{"url": "..."}` and `Authorization: Bearer <apiKey>`.
- Returns a title header, normalized URL, and Markdown content.
- Responses default to the first 10,000 characters. When truncated, the result includes the next `offset` value and says the cache can be reused.
- The complete response is cached on disk under `~/.pi/agent/cache/web-fetch/`, keyed by `endpoint + url`.
- Each cache file stores the complete request metadata and raw response (`title` + full `content`), never the API key. Reading more with `offset`/`maxChars` hits the cache without re-fetching or paying again.
- Cache entries are retained indefinitely by default and are never automatically deleted; remove the cache directory to clear them.
- Cached responses are labeled with `[Cached at <ISO timestamp>]` so the model knows how old the data is. Set `refresh: true` to bypass the cache and force a fresh API fetch; the fresh response replaces the entry.
- URLs longer than 8192 characters or containing credentials/control characters are rejected.
- HTTP errors, redirects, oversized responses, invalid JSON, and timeouts fail with sanitized messages; API keys are redacted from error text.
- Redirects are not followed to avoid leaking the bearer token; the endpoint must be HTTPS.

## Cost

DeepSeek Fetch API is billed per successful request that returns usable content (see DeepSeek API docs for current pricing; failed or empty fetches are not billed). Repeated reads of the same URL hit the persistent cache and do not call the API again unless refreshed.

## Notes

- The fetched content is retrieved by DeepSeek's servers, so pages blocked from your local network can still be fetched.
- JavaScript-heavy or login-gated pages may return only landing/login text.
- Very large pages (for example long RFCs) are cached in full; use `offset` and `maxChars` to page through them.
