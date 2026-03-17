/**
 * Port of anomalyco/opencode websearch + webfetch tools to a pi extension.
 * Source reference: https://github.com/anomalyco/opencode (tool/websearch.ts, tool/webfetch.ts)
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StringEnum } from "@mariozechner/pi-ai";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationResult,
	truncateHead,
} from "@mariozechner/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { convert as htmlToText } from "html-to-text";
import TurndownService from "turndown";

const WEBSEARCH_DESCRIPTION = `- Search the web using Exa AI - performs real-time web searches and can scrape content from specific URLs
- Provides up-to-date information for current events and recent data
- Supports configurable result counts and returns the content from the most relevant websites
- Use this tool for accessing information beyond knowledge cutoff
- Searches are performed automatically within a single API call

Usage notes:
  - Supports live crawling modes: 'fallback' (backup if cached unavailable) or 'preferred' (prioritize live crawling)
  - Search types: 'auto' (balanced), 'fast' (quick results). 'deep' is accepted as an alias and automatically downgraded to 'auto' for compatibility.
  - Configurable context length for optimal LLM integration
  - Domain filtering and advanced search options available

The current year is ${new Date().getFullYear()}. You MUST use this year when searching for recent information or current events
- Example: If the current year is ${new Date().getFullYear()} and the user asks for \"latest AI news\", search for \"AI news ${new Date().getFullYear()}\"`;

const WEBFETCH_DESCRIPTION = `- Fetches content from a specified URL
- Takes a URL and optional format as input
- Fetches the URL content, converts to requested format (markdown by default)
- Returns the content in the specified format
- Use this tool when you need to retrieve and analyze web content

Usage notes:
  - IMPORTANT: if another tool is present that offers better web fetching capabilities, is more targeted to the task, or has fewer restrictions, prefer using that tool instead of this one.
  - The URL must be a fully-formed valid URL
  - HTTP URLs will be automatically upgraded to HTTPS
  - Format options: \"markdown\" (default), \"text\", or \"html\"
  - This tool is read-only and does not modify any files
  - Results may be summarized if the content is very large`;

const WEBSEARCH_URL = "https://mcp.exa.ai/mcp";
const WEBSEARCH_DEFAULT_RESULTS = 8;
const WEBSEARCH_TIMEOUT_MS = 25_000;

const WEBFETCH_MAX_BYTES = 5 * 1024 * 1024;
const WEBFETCH_DEFAULT_TIMEOUT_S = 30;
const WEBFETCH_MAX_TIMEOUT_S = 120;

const webSearchParams = Type.Object({
	query: Type.String({ description: "Websearch query" }),
	numResults: Type.Optional(Type.Number({ description: "Number of search results to return (default: 8)" })),
	livecrawl: Type.Optional(
		StringEnum(["fallback", "preferred"] as const, {
			description:
				"Live crawl mode - 'fallback': use live crawling as backup if cached content unavailable, 'preferred': prioritize live crawling",
		}),
	),
	type: Type.Optional(
		StringEnum(["auto", "fast", "deep"] as const, {
			description:
				"Search type - 'auto': balanced, 'fast': quick. 'deep' is accepted for compatibility and automatically downgraded to 'auto'.",
		}),
	),
	contextMaxCharacters: Type.Optional(
		Type.Number({ description: "Maximum characters for context string optimized for LLMs" }),
	),
});

const webFetchParams = Type.Object({
	url: Type.String({ description: "The URL to fetch content from" }),
	format: Type.Optional(
		StringEnum(["text", "markdown", "html"] as const, {
			description: "The format to return the content in (text, markdown, html). Default: markdown",
		}),
	),
	timeout: Type.Optional(Type.Number({ description: "Optional timeout in seconds (max 120)" })),
});

type WebSearchParams = Static<typeof webSearchParams>;
type WebFetchParams = Static<typeof webFetchParams>;

interface SearchResponse {
	result?: {
		content?: Array<{
			type?: string;
			text?: string;
		}>;
	};
}

type RequestedSearchType = "auto" | "fast" | "deep" | undefined;
type EffectiveSearchType = "auto" | "fast";

function normalizeSearchType(type: RequestedSearchType): { effective: EffectiveSearchType; downgraded: boolean } {
	if (type === "fast") {
		return { effective: "fast", downgraded: false };
	}
	if (type === "deep") {
		return { effective: "auto", downgraded: true };
	}
	return { effective: "auto", downgraded: false };
}

function isInvalidSearchTypeError(text: string): boolean {
	return text.includes("invalid_enum_value") || text.includes("Expected 'auto' | 'fast'");
}

function withTimeout(ms: number, signal?: AbortSignal) {
	const controller = new AbortController();
	const id = globalThis.setTimeout(() => controller.abort(), ms);
	const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
	return {
		signal: combined,
		clear: () => globalThis.clearTimeout(id),
	};
}

function truncateOutput(output: string) {
	const truncation = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});

	let text = truncation.content;
	let fullOutputPath: string | undefined;
	let truncationDetails: TruncationResult | undefined;

	if (truncation.truncated) {
		const dir = mkdtempSync(join(tmpdir(), "pi-opencode-web-"));
		fullOutputPath = join(dir, "output.txt");
		writeFileSync(fullOutputPath, output, "utf-8");
		truncationDetails = truncation;

		text += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`;
		text += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
		text += ` Full output saved to: ${fullOutputPath}]`;
	}

	return { text, fullOutputPath, truncation: truncationDetails };
}

function parseSearchResult(rawText: string): string | undefined {
	const lines = rawText.split(/\r?\n/);

	for (const line of lines) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (!payload || payload === "[DONE]") continue;

		try {
			const parsed = JSON.parse(payload) as SearchResponse;
			const firstText = parsed.result?.content?.find((part) => typeof part.text === "string")?.text;
			if (firstText) return firstText;
		} catch {
			// Ignore malformed SSE chunks
		}
	}

	return undefined;
}

function normalizeUrl(input: string): string {
	const raw = input.trim();
	const url = new URL(raw);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("URL must start with http:// or https://");
	}
	if (url.protocol === "http:") {
		url.protocol = "https:";
	}
	return url.toString();
}

function buildAcceptHeader(format: "markdown" | "text" | "html") {
	switch (format) {
		case "markdown":
			return "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
		case "text":
			return "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
		case "html":
			return "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";
	}
}

function convertHtmlToMarkdown(html: string): string {
	const turndown = new TurndownService({
		headingStyle: "atx",
		hr: "---",
		bulletListMarker: "-",
		codeBlockStyle: "fenced",
		emDelimiter: "*",
	});
	turndown.remove(["script", "style", "meta", "link", "noscript", "iframe", "object", "embed"]);
	return turndown.turndown(html);
}

function extractTextFromHtml(html: string): string {
	return htmlToText(html, {
		selectors: [
			{ selector: "script", format: "skip" },
			{ selector: "style", format: "skip" },
			{ selector: "noscript", format: "skip" },
			{ selector: "iframe", format: "skip" },
			{ selector: "object", format: "skip" },
			{ selector: "embed", format: "skip" },
		],
		wordwrap: false,
		preserveNewlines: true,
	});
}

export default function opencodeWebTools(pi: ExtensionAPI) {
	pi.registerTool({
		name: "websearch",
		label: "Web Search",
		description: WEBSEARCH_DESCRIPTION,
		parameters: webSearchParams,
		async execute(_toolCallId, params: WebSearchParams, signal) {
			if (!params.query.trim()) {
				throw new Error("Query must not be empty");
			}

			const timeout = withTimeout(WEBSEARCH_TIMEOUT_MS, signal);
			const requestedType = params.type;
			let { effective: effectiveType, downgraded } = normalizeSearchType(requestedType);
			let fallbackRetriedToAuto = false;

			const executeSearch = async (type: EffectiveSearchType) => {
				const body = {
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "web_search_exa",
						arguments: {
							query: params.query,
							type,
							numResults: params.numResults ?? WEBSEARCH_DEFAULT_RESULTS,
							livecrawl: params.livecrawl ?? "fallback",
							contextMaxCharacters: params.contextMaxCharacters,
						},
					},
				};

				const response = await fetch(WEBSEARCH_URL, {
					method: "POST",
					headers: {
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
					},
					body: JSON.stringify(body),
					signal: timeout.signal,
				});

				const text = await response.text();
				return { ok: response.ok, status: response.status, text };
			};

			try {
				let search = await executeSearch(effectiveType);

				if (!search.ok && isInvalidSearchTypeError(search.text) && effectiveType !== "auto") {
					effectiveType = "auto";
					fallbackRetriedToAuto = true;
					downgraded = true;
					search = await executeSearch(effectiveType);
				}

				if (!search.ok) {
					throw new Error(`Search error (${search.status}): ${search.text}`);
				}

				const parsed = parseSearchResult(search.text);
				const output = parsed ?? "No search results found. Please try a different query.";
				const truncated = truncateOutput(output);

				return {
					content: [{ type: "text", text: truncated.text }],
					details: {
						query: params.query,
						numResults: params.numResults ?? WEBSEARCH_DEFAULT_RESULTS,
						livecrawl: params.livecrawl ?? "fallback",
						requestedType: requestedType ?? "auto",
						effectiveType,
						typeDowngraded: downgraded,
						fallbackRetriedToAuto,
						contextMaxCharacters: params.contextMaxCharacters,
						fullOutputPath: truncated.fullOutputPath,
						truncation: truncated.truncation,
					},
				};
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					throw new Error("Search request timed out");
				}
				throw error;
			} finally {
				timeout.clear();
			}
		},
	});

	pi.registerTool({
		name: "webfetch",
		label: "Web Fetch",
		description: WEBFETCH_DESCRIPTION,
		parameters: webFetchParams,
		async execute(_toolCallId, params: WebFetchParams, signal) {
			const url = normalizeUrl(params.url);
			const format = params.format ?? "markdown";
			const timeoutSeconds = Math.min(params.timeout ?? WEBFETCH_DEFAULT_TIMEOUT_S, WEBFETCH_MAX_TIMEOUT_S);
			const timeout = withTimeout(timeoutSeconds * 1000, signal);

			const headers = {
				"User-Agent":
					"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
				Accept: buildAcceptHeader(format),
				"Accept-Language": "en-US,en;q=0.9",
			};

			try {
				const initial = await fetch(url, { signal: timeout.signal, headers });
				const response =
					initial.status === 403 && initial.headers.get("cf-mitigated") === "challenge"
						? await fetch(url, { signal: timeout.signal, headers: { ...headers, "User-Agent": "opencode" } })
						: initial;

				if (!response.ok) {
					throw new Error(`Request failed with status code: ${response.status}`);
				}

				const contentLength = response.headers.get("content-length");
				if (contentLength && Number.parseInt(contentLength, 10) > WEBFETCH_MAX_BYTES) {
					throw new Error("Response too large (exceeds 5MB limit)");
				}

				const buffer = await response.arrayBuffer();
				if (buffer.byteLength > WEBFETCH_MAX_BYTES) {
					throw new Error("Response too large (exceeds 5MB limit)");
				}

				const contentType = response.headers.get("content-type") ?? "";
				const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
				const title = `${url} (${contentType || "unknown"})`;

				const isImage = mime.startsWith("image/") && mime !== "image/svg+xml" && mime !== "image/vnd.fastbidsheet";
				if (isImage) {
					const base64 = Buffer.from(buffer).toString("base64");
					return {
						content: [
							{ type: "text", text: `Image fetched successfully from ${url}` },
							{ type: "image", data: base64, mimeType: mime || "image/png" },
						],
						details: {
							url,
							format,
							mime,
							bytes: buffer.byteLength,
							title,
						},
					};
				}

				const content = new TextDecoder().decode(buffer);
				let output = content;

				if (format === "markdown" && contentType.includes("text/html")) {
					output = convertHtmlToMarkdown(content);
				} else if (format === "text" && contentType.includes("text/html")) {
					output = extractTextFromHtml(content);
				}

				const truncated = truncateOutput(output);

				return {
					content: [{ type: "text", text: truncated.text }],
					details: {
						url,
						format,
						mime,
						bytes: buffer.byteLength,
						title,
						fullOutputPath: truncated.fullOutputPath,
						truncation: truncated.truncation,
					},
				};
			} catch (error) {
				if (error instanceof Error && error.name === "AbortError") {
					throw new Error(`Request timed out after ${timeoutSeconds}s`);
				}
				throw error;
			} finally {
				timeout.clear();
			}
		},
	});
}
