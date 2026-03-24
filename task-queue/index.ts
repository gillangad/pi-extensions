import { existsSync, watch } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

const STATUS_KEY = "taskq";
const WIDGET_KEY = "taskq-widget";
const QUEUE_FILE_NAME = "qlist.md";
const REQUIRED_TOOLS = ["read", "edit", "write"];
const WIDGET_SEPARATOR = "----------------------------------------";

interface QueueItem {
	index: number;
	checked: boolean;
	text: string;
	notes: string[];
	blocked: boolean;
}

interface QueueSummary {
	total: number;
	pending: number;
	done: number;
	blocked: number;
	runnable: number;
}

interface RuntimeState {
	captureEnabled: boolean;
	runActive: boolean;
	stopAfterRun: boolean;
	queueChangedDuringRun: boolean;
	queueFile: string;
	watcher: ReturnType<typeof watch> | null;
}

function ensureRequiredTools(pi: ExtensionAPI) {
	const activeTools = pi.getActiveTools();
	const missingTools = REQUIRED_TOOLS.filter((tool) => !activeTools.includes(tool));
	if (missingTools.length === 0) return [];

	pi.setActiveTools([...new Set([...activeTools, ...missingTools])]);
	return missingTools;
}

function compactText(input: string): string {
	return input
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.join(" ");
}

function truncateText(input: string, maxChars: number): string {
	if (input.length <= maxChars) return input;
	if (maxChars <= 1) return "…";
	return `${input.slice(0, maxChars - 1)}…`;
}

function parseQueue(content: string): QueueItem[] {
	const items: QueueItem[] = [];
	let current: QueueItem | null = null;

	for (const rawLine of content.split(/\r?\n/)) {
		const taskMatch = rawLine.match(/^\s*-\s*\[([ xX])\]\s+(.+?)\s*$/);
		if (taskMatch) {
			current = {
				index: items.length + 1,
				checked: taskMatch[1]?.toLowerCase() === "x",
				text: taskMatch[2]?.trim() ?? "",
				notes: [],
				blocked: false,
			};
			items.push(current);
			continue;
		}

		if (!current) continue;

		const indentedBulletMatch = rawLine.match(/^\s{2,}-\s+(.*?)\s*$/);
		if (indentedBulletMatch) {
			const note = indentedBulletMatch[1]?.trim();
			if (note) current.notes.push(note);
			continue;
		}

		const indentedLineMatch = rawLine.match(/^\s{2,}(.*?)\s*$/);
		if (indentedLineMatch) {
			const continuation = indentedLineMatch[1]?.trim();
			if (!continuation) continue;
			if (current.notes.length === 0) {
				current.notes.push(continuation);
			} else {
				current.notes[current.notes.length - 1] += ` ${continuation}`;
			}
		}
	}

	for (const item of items) {
		item.blocked = item.notes.some((note) => note.toLowerCase().startsWith("blocker:"));
	}

	return items;
}

function summarizeQueue(items: QueueItem[]): QueueSummary {
	const total = items.length;
	const done = items.filter((item) => item.checked).length;
	const pending = total - done;
	const blocked = items.filter((item) => !item.checked && item.blocked).length;
	const runnable = items.filter((item) => !item.checked && !item.blocked).length;
	return { total, pending, done, blocked, runnable };
}

function formatItemLine(item: QueueItem): string {
	const marker = item.checked ? "✓" : item.blocked ? "⚠" : "☐";
	const id = `#${String(item.index).padStart(2, "0")}`;
	return `${id} ${marker} ${truncateText(item.text, 96)}`;
}

function notePriority(note: string): number {
	const normalized = note.toLowerCase();
	if (normalized.startsWith("answer:")) return 0;
	if (normalized.startsWith("result:")) return 1;
	if (normalized.startsWith("blocker:")) return 2;
	return 3;
}

function pickNotes(item: QueueItem, maxNotes: number): string[] {
	if (item.notes.length === 0 || maxNotes <= 0) return [];

	const ordered = [...item.notes].sort((a, b) => notePriority(a) - notePriority(b));
	return ordered.slice(0, maxNotes);
}

function renderWidgetLines(state: RuntimeState, queueFile: string, items: QueueItem[], maxLines = 30): string[] {
	const summary = summarizeQueue(items);
	const pending = items.filter((item) => !item.checked);
	const done = items.filter((item) => item.checked);
	const current = pending.find((item) => !item.blocked) ?? pending[0];

	const mode = state.runActive ? "RUNNING" : "IDLE";
	const stopMode = state.stopAfterRun ? " (stop after run)" : "";
	const captureMode = state.captureEnabled ? "ON" : "OFF";

	const lines: string[] = [
		WIDGET_SEPARATOR,
		`[taskq] ${queueFile}`,
		`mode: ${mode}${stopMode} | capture: ${captureMode}`,
		`items: ${summary.pending} pending • ${summary.done} done • ${summary.blocked} blocked • ${summary.total} total`,
	];

	if (summary.total === 0) {
		lines.push("queue is empty — type a message to add the first task");
		return lines;
	}

	if (current) {
		lines.push(`now: ${formatItemLine(current)}`);
	}

	if (pending.length > 0) {
		lines.push("");
		lines.push("pending:");
		const pendingToShow = pending.slice(0, 8);
		for (const item of pendingToShow) {
			lines.push(`  ${formatItemLine(item)}`);
			for (const note of pickNotes(item, 1)) {
				lines.push(`    ↳ ${truncateText(note, 110)}`);
			}
		}
		if (pending.length > pendingToShow.length) {
			lines.push(`  ... ${pending.length - pendingToShow.length} more pending item(s)`);
		}
	}

	if (done.length > 0) {
		lines.push("");
		lines.push("recent done:");
		const doneToShow = done.slice(Math.max(0, done.length - 4));
		for (const item of doneToShow) {
			lines.push(`  ${formatItemLine(item)}`);
			for (const note of pickNotes(item, 2)) {
				lines.push(`    ↳ ${truncateText(note, 110)}`);
			}
		}
		if (done.length > doneToShow.length) {
			lines.push(`  ... ${done.length - doneToShow.length} older completed item(s)`);
		}
	}

	if (lines.length <= maxLines) return lines;
	const hiddenLines = lines.length - maxLines + 1;
	return [...lines.slice(0, maxLines - 1), `... (${hiddenLines} more line${hiddenLines === 1 ? "" : "s"})`];
}

function buildRunPrompt(queueFileName: string): string {
	return `Task Queue run is active.

Source of truth: ${queueFileName} in the current project.

Execution rules:
1) Read ${queueFileName} and find unchecked points matching: - [ ] ...
2) Process unchecked points in order.
3) If a point is a question, answer it directly under that point.
4) If a point is an action task, do the work and summarize the result under that point.
5) For each completed point:
   - mark it done: - [x] ...
   - append a short indented note using one of:
     - answer: ...
     - result: ...
6) If blocked, leave it unchecked and append:
   - blocker: ...
7) If an unchecked point already has a blocker and nothing changed, skip it for now.
8) After each completed or updated point, re-read ${queueFileName} before deciding the next point.
9) Before stopping, do one final re-read of ${queueFileName}.
10) If unchecked non-blocked points remain, continue. If only blocked points remain, you may stop.
11) Do not reply in chat. Write all progress and answers into ${queueFileName}.`;
}

function buildRunReminderMessage(queueFileName: string, queueChangedDuringRun: boolean): AgentMessage {
	const base = `Task Queue reminder: before stopping, re-read ${queueFileName}. Continue if unchecked non-blocked points exist. Write updates into ${queueFileName}, not chat.`;
	const suffix = queueChangedDuringRun ? ` New points were appended during this run. Re-read ${queueFileName} now.` : "";
	return {
		role: "custom",
		customType: "taskq-run-reminder",
		content: `${base}${suffix}`,
		display: false,
		timestamp: Date.now(),
	};
}

async function ensureQueueFile(path: string) {
	await mkdir(dirname(path), { recursive: true });
	if (!existsSync(path)) {
		await writeFile(
			path,
			[
				"# Task Queue",
				"",
				"<!-- Add points as markdown checkboxes -->",
				"<!-- Example: - [ ] Explain the auth flow -->",
				"",
			].join("\n"),
			"utf8",
		);
	}
}

async function readQueueFile(path: string): Promise<string> {
	return readFile(path, "utf8");
}

async function appendPoint(path: string, message: string) {
	const cleaned = compactText(message);
	if (!cleaned) return;
	await appendFile(path, `\n- [ ] ${cleaned}\n`, "utf8");
}

function setStatus(ctx: ExtensionContext, state: RuntimeState, note?: string) {
	if (!state.captureEnabled && !state.runActive) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		return;
	}

	const parts = ["TASKQ"];
	if (state.captureEnabled) parts.push("CAPTURE ON");
	if (state.runActive) parts.push("RUNNING");
	if (state.stopAfterRun) parts.push("STOP AFTER RUN");
	if (note) parts.push(note);
	ctx.ui.setStatus(STATUS_KEY, parts.join(" | "));
}

async function updateWidget(ctx: ExtensionContext, state: RuntimeState, maxLines = 30) {
	if (!ctx.hasUI || (!state.captureEnabled && !state.runActive)) {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}

	const content = await readQueueFile(state.queueFile).catch(() => "");
	const items = parseQueue(content);
	ctx.ui.setWidget(WIDGET_KEY, renderWidgetLines(state, state.queueFile, items, maxLines));
}

function startWatcher(ctx: ExtensionContext, state: RuntimeState) {
	if (state.watcher) state.watcher.close();
	try {
		state.watcher = watch(state.queueFile, () => {
			void updateWidget(ctx, state);
		});
	} catch {
		state.watcher = null;
	}
}

function stopWatcher(state: RuntimeState) {
	if (state.watcher) {
		state.watcher.close();
		state.watcher = null;
	}
}

async function maybeStartRun(pi: ExtensionAPI, ctx: ExtensionContext, state: RuntimeState): Promise<boolean> {
	if (!state.captureEnabled) return false;
	if (state.runActive || state.stopAfterRun) return false;
	if (!ctx.isIdle() || ctx.hasPendingMessages()) return false;

	await ensureQueueFile(state.queueFile);
	const content = await readQueueFile(state.queueFile).catch(() => "");
	const items = parseQueue(content);
	const summary = summarizeQueue(items);

	if (summary.runnable <= 0) {
		setStatus(
			ctx,
			state,
			summary.pending > 0
				? `${summary.blocked} blocked item${summary.blocked === 1 ? "" : "s"} waiting`
				: undefined,
		);
		await updateWidget(ctx, state);
		return false;
	}

	const addedTools = ensureRequiredTools(pi);
	state.runActive = true;
	state.queueChangedDuringRun = false;

	setStatus(
		ctx,
		state,
		`starting ${summary.runnable} runnable point${summary.runnable === 1 ? "" : "s"}`,
	);
	await updateWidget(ctx, state);

	if (addedTools.length > 0) {
		ctx.ui.notify(`taskq enabled required tools: ${addedTools.join(", ")}`, "info");
	}

	pi.sendMessage(
		{
			customType: "taskq-run",
			content: buildRunPrompt(basename(state.queueFile)),
			display: false,
		},
		{ triggerTurn: true },
	);

	return true;
}

export default function taskQueue(pi: ExtensionAPI) {
	const state: RuntimeState = {
		captureEnabled: false,
		runActive: false,
		stopAfterRun: false,
		queueChangedDuringRun: false,
		queueFile: join(process.cwd(), QUEUE_FILE_NAME),
		watcher: null,
	};

	pi.registerCommand("taskq", {
		description: "Toggle Task Queue mode on/off (capture + auto-worker)",
		handler: async (_args, ctx) => {
			if (state.captureEnabled) {
				state.captureEnabled = false;
				if (state.runActive) {
					state.stopAfterRun = true;
					ctx.ui.notify("taskq capture disabled; current run will finish, then stop", "info");
				} else {
					state.stopAfterRun = false;
					stopWatcher(state);
					ctx.ui.notify("taskq disabled", "info");
				}
				setStatus(ctx, state);
				await updateWidget(ctx, state);
				return;
			}

			const resumingFromStopAfterRun = state.runActive && state.stopAfterRun;

			state.queueFile = join(ctx.cwd, QUEUE_FILE_NAME);
			await ensureQueueFile(state.queueFile);
			state.captureEnabled = true;
			state.stopAfterRun = false;
			startWatcher(ctx, state);

			const addedTools = ensureRequiredTools(pi);
			setStatus(ctx, state, state.queueFile);
			await updateWidget(ctx, state);
			if (resumingFromStopAfterRun) {
				ctx.ui.notify("taskq capture re-enabled; run chaining will continue", "info");
			} else {
				ctx.ui.notify(`taskq enabled (${state.queueFile})`, "info");
			}
			if (addedTools.length > 0) {
				ctx.ui.notify(`taskq enabled required tools: ${addedTools.join(", ")}`, "info");
			}

			await maybeStartRun(pi, ctx, state);
		},
	});

	pi.on("input", async (event, ctx) => {
		if (!state.captureEnabled) return { action: "continue" as const };
		if (event.source !== "interactive") return { action: "continue" as const };
		if (event.text.trim().startsWith("/")) return { action: "continue" as const };

		const text = event.text.trim();
		if (!text) return { action: "handled" as const };

		await ensureQueueFile(state.queueFile);
		await appendPoint(state.queueFile, text);
		if (state.runActive) state.queueChangedDuringRun = true;

		setStatus(ctx, state, state.runActive ? "point queued during run" : "point queued");
		await updateWidget(ctx, state);
		if (!state.runActive) {
			await maybeStartRun(pi, ctx, state);
		}
		return { action: "handled" as const };
	});

	pi.on("context", async (event) => {
		if (!state.runActive) return;
		return {
			messages: [
				...event.messages,
				buildRunReminderMessage(basename(state.queueFile), state.queueChangedDuringRun),
			],
		};
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (!state.runActive) return;

		state.runActive = false;
		state.queueChangedDuringRun = false;

		const content = await readQueueFile(state.queueFile).catch(() => "");
		const items = parseQueue(content);
		const summary = summarizeQueue(items);

		setStatus(
			ctx,
			state,
			summary.pending > 0 ? `${summary.pending} pending point${summary.pending === 1 ? "" : "s"}` : undefined,
		);
		await updateWidget(ctx, state);

		if (state.stopAfterRun) {
			state.stopAfterRun = false;
			if (!state.captureEnabled) {
				stopWatcher(state);
			}
			setStatus(
				ctx,
				state,
				summary.pending > 0 ? `${summary.pending} pending point${summary.pending === 1 ? "" : "s"}` : undefined,
			);
			await updateWidget(ctx, state);
			ctx.ui.notify("taskq run finished; taskq will remain off", "info");
			return;
		}

		if (!state.captureEnabled) {
			stopWatcher(state);
			return;
		}

		if (summary.runnable > 0) {
			await maybeStartRun(pi, ctx, state);
			return;
		}

		if (summary.pending > 0) {
			ctx.ui.notify(
				`taskq paused: ${summary.blocked} blocked point${summary.blocked === 1 ? "" : "s"} remaining`,
				"info",
			);
		} else {
			ctx.ui.notify("taskq queue is clear", "info");
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		state.captureEnabled = false;
		state.runActive = false;
		state.stopAfterRun = false;
		state.queueChangedDuringRun = false;
		stopWatcher(state);
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	});
}
