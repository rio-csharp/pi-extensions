# pi-extensions

Standalone extensions for the [pi coding agent](https://github.com/earendil-works/pi-coding-agent). Each one is self-contained: copy or hardlink its directory into `~/.pi/agent/extensions/` and `/reload` pi.

## Extensions

- [background-tasks](extensions/background-tasks/) — run shell commands in the background with logs that survive `/reload`
- [compact-footer](extensions/compact-footer/) — one-line status footer (pure renderer)
- [compact-groups](extensions/compact-groups/) — one extra fold layer over tool/thinking runs between messages
- [compact-tool-ui](extensions/compact-tool-ui/) — compact tool-call and thinking rendering
- [imagegen](extensions/imagegen/) — `generate_image` text-to-image and image editing tool
- [keep-model-on-new](extensions/keep-model-on-new/) — carries the active model into `/new` sessions
- [kimi-usage](extensions/kimi-usage/) — built-in Kimi usage percentages as a status
- [mcp-sanitize](extensions/mcp-sanitize/) — strips hostile characters from built-in MCP tool results
- [opendesign-usage](extensions/opendesign-usage/) — OpenDesign (AMR) 5h/7d allowance windows as a status
- [provider-balance](extensions/provider-balance/) — active custom provider's balance (from `models.json`) as a status
- [subagent](extensions/subagent/) — background pi subprocesses with supervision
- [tps-stats](extensions/tps-stats/) — recent average output speed, time-to-first-token, and cache hit rate as a status
- [web-fetch](extensions/web-fetch/) — DeepSeek-powered web_fetch tool with cached Markdown content
- [web-search](extensions/web-search/) — DeepSeek-powered web_search tool for navigation results

Example configs live in [config-examples](config-examples/).

## Development

`npm run check` — typecheck all extensions and run security tests.

## License

MIT, see [LICENSE](LICENSE).
