# opencode-web-tools

Port of `anomalyco/opencode` web tools to pi.

This extension registers two tools:
- `websearch`
- `webfetch`

## Overview

`websearch` and `webfetch` are intentionally different:
- `websearch` = search engine call (Exa MCP backend)
- `webfetch` = direct URL retrieval and content conversion

## Tool: websearch

Performs web search through Exa MCP endpoint:
- Endpoint: `https://mcp.exa.ai/mcp`
- Method: JSON-RPC `tools/call`
- Tool name used upstream: `web_search_exa`

### Parameters
- `query` (string, required)
- `numResults` (number, optional, default `8`)
- `livecrawl` (`fallback` | `preferred`, optional, default `fallback`)
- `type` (`auto` | `fast` | `deep`, optional)
- `contextMaxCharacters` (number, optional)

### Search type compatibility behavior
Some Exa MCP deployments only accept `type: "auto" | "fast"`.
This extension prevents failures by:
1. accepting `deep` in the tool schema for compatibility,
2. downgrading `deep -> auto` before request,
3. retrying once with `auto` if backend still rejects search type.

Tool result details include:
- `requestedType`
- `effectiveType`
- `typeDowngraded`
- `fallbackRetriedToAuto`

## Tool: webfetch

Fetches a URL directly and returns content in requested format.

### Parameters
- `url` (string, required)
- `format` (`markdown` | `text` | `html`, optional, default `markdown`)
- `timeout` (number seconds, optional, max `120`)

### Behavior
- Validates URL scheme (`http://` or `https://`)
- Upgrades `http://` URLs to `https://`
- Applies format-specific `Accept` headers
- Retries once with alternate User-Agent when a Cloudflare challenge pattern is detected
- Enforces max response size: `5MB`
- For non-SVG images, returns inline image content in tool result
- For HTML:
  - `markdown` format uses Turndown conversion
  - `text` format uses HTML text extraction
  - `html` format returns raw HTML

## Output and truncation

For large text outputs (both tools), output is truncated using pi-safe limits:
- max `2000` lines
- max `50KB`

When truncation occurs, full output is saved to a temp file and path is included in tool result details.

## Dependencies

- `turndown` (HTML -> Markdown)
- `html-to-text` (HTML -> plain text)
