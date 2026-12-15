# web-search

Adds the `web_search` tool, backed by the DeepSeek Search API:

```json
{
  "results": [
    {
      "title": "Example result",
      "url": "https://example.com/",
      "snippet": "Short summary for navigation."
    }
  ]
}
```

`web_search` returns navigation results only: title, URL, and a short snippet. Use `web_fetch` to read a selected page.

## Configure

Create `~/.pi/agent/web-search.json`:

```json
{
  "endpoint": "https://api.deepseek.com/v1/tools/search",
  "apiKey": "$DEEPSEEK_API_KEY"
}
```

- `endpoint` is optional and defaults to `https://api.deepseek.com/v1/tools/search`. It must be HTTPS without embedded credentials or a fragment.
- `apiKey` may be a literal key or a `$ENV_VAR` reference. If omitted, the extension falls back to `DEEPSEEK_API_KEY` or `DeepSeek_API_Key`.
- Without a config file, the endpoint and API key defaults above are used.

## Behaviour

- Search query: 1–128 characters; DeepSeek operators such as `site:`, `lang:`, `after:`, and `before:` are passed through.
- `limit` maps to DeepSeek `count` (1–50, default 8).
- `need_content` is always `false`; search results deliberately omit full page content.
- Identical searches (`endpoint + query + limit`) are cached on disk under `~/.pi/agent/cache/web-search/`. Each file stores the complete request metadata and raw response (never the API key) and is retained indefinitely by default; remove the cache directory to clear it.
- Results are deduplicated by normalized URL after removing fragments and common tracking parameters.
- Titles and snippets are whitespace-normalized and stripped of control characters, without artificial length caps; the long `summary` field is only used when `snippet` is empty.
- HTTP errors, redirects, oversized responses, timeouts, and invalid JSON fail with sanitized messages; API keys are redacted from error text.
- Search requests use `https://`; redirects are not followed to avoid leaking the bearer token.

## Query syntax

Search operators are passed through to DeepSeek:

```text
site:github.com OR site:huggingface.co
-site:example.com
-term
"exact phrase"
lang:zh,en
after:2025-01-01
before:2026-06-01
```

Combine operators with spaces. The interface is documented in the tool description and prompt guidelines so the model can use them.

## Cost and limits

DeepSeek Search API is billed per successful search request (see DeepSeek API docs for current pricing). Successful requests with results are charged; empty results and failed requests are not.

## Notes

- Search results depend on DeepSeek's index. Chinese queries generally work well; international coverage may be weaker or prefer localized pages.
- Requires `web_fetch` (separate extension) to read selected results.
