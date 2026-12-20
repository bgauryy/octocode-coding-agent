/**
 * `open` (`crates/octocode-tui/WIRE.md` §5): a link or file the user clicked opens through the shared opener (`modes/reference-opener.ts`),
 * only when the host sent that target in this session. A backlog item link of this workspace opens the item here
 * (`openItemLink` routes it) instead of the browser. A terminal editor is handed back
 * (`{run}`) for the client to run in the foreground, as it runs `$EDITOR`.
 */

import { markdownReferences } from "@octocodeai/octocode-tui";
import type { TerminalHostFrame, TerminalResponseData } from "@octocodeai/octocode-contracts";
import { openItemLink } from "../../octocode/shared/item-ref.ts";
import { openReferenceWith, type ReferenceNotices, referenceLocation } from "../reference-opener.ts";

/** How many targets are kept to check clicks against; the oldest go first. */
const MAX_TARGETS = 20_000;
/** A target longer than this is not kept, and a string longer than `MAX_SCANNED_CHARS` is read only up to it. */
const MAX_TARGET_CHARS = 2048;
const MAX_SCANNED_CHARS = 1024 * 1024;

/** An `asset.read` answer: the bytes of a file, with nothing in them a person can click. */
const isAssetPayload = (data: unknown): boolean =>
	typeof data === "object" && data !== null && "asset" in data && "encoding" in data && "data" in data;

/** The text of every string value in `value`, depth first. */
function* strings(value: unknown): Generator<string> {
	if (typeof value === "string") yield value;
	else if (Array.isArray(value)) for (const item of value) yield* strings(item);
	else if (typeof value === "object" && value !== null) for (const item of Object.values(value)) yield* strings(item);
}

/**
 * The links and files the client was shown, as the client links them (`markdownReferences`: Markdown links, bare URLs
 * and file references such as `src/a.ts:12` or `~/x/b.md`). A click opens only a target in here, matched exactly: a
 * name that is merely part of shown text does not count.
 */
export class SentText {
	/** Hrefs as the client sends them (`https:`, `mailto:` and `file:` with its `#L` position), newest last. */
	private readonly urls = new Set<string>();
	/** The files among them, by absolute path: a position does not make a file another one. */
	private readonly files = new Set<string>();
	/** Previous widget lines per widget key, so unchanged widget lines are not re-lexed on every tick. */
	private readonly widgets = new Map<string, readonly string[]>();

	get size(): number {
		return this.urls.size;
	}

	/** Drops every target recorded from an earlier session (`Bridge.rebind`). */
	clear(): void {
		this.urls.clear();
		this.files.clear();
		this.widgets.clear();
	}

	/**
	 * Keeps what `frame` shows: stream frames, reports, dialogs and notices, and the answers to the client's requests
	 * (`/changelog`, `/diff`, `/help`, `/context`, `/btw`, history pages). A refusal is left out, since it quotes what
	 * the client asked for and the host never showed that; so are an asset's bytes. Streaming deltas skip eager lexing
	 * (`openForClient` lazily scans full session text on click misses). Relative files resolve against `cwd`.
	 */
	record(frame: TerminalHostFrame, cwd: string): void {
		const frameType = frame.type as string;
		if (
			frameType === "host.tick" ||
			frameType === "host.beat" ||
			frameType === "host.footer" ||
			frameType === "history.before"
		) {
			return;
		}
		if (frame.type === "response") {
			if (!frame.ok || isAssetPayload(frame.data)) return;
			this.recordValue(frame, cwd);
			return;
		}
		if (frame.type === "ui.request") {
			const method = frame.request.method as string;
			if (
				method === "setWorkingMessage" ||
				method === "setWorkingIndicator" ||
				method === "setStatus" ||
				method === "setTitle"
			) {
				return;
			}
			if (frame.request.method === "setWidget") {
				const lines = frame.request.widgetLines;
				if (!lines || lines.length === 0) {
					this.widgets.delete(frame.request.widgetKey);
					return;
				}
				const previous = this.widgets.get(frame.request.widgetKey);
				const seen = previous ? new Set(previous) : undefined;
				this.widgets.set(frame.request.widgetKey, lines);
				for (const line of lines) {
					if (!seen?.has(line)) this.recordValue(line, cwd);
				}
				return;
			}
			this.recordValue(frame, cwd);
			return;
		}
		// Session snapshots, message/tool stream events, and host tick/meta frames either have no clickable links
		// or carry transcript content that `openForClient` scans lazily via `scanSession()` on click misses.
		if (
			frame.type === "notify" ||
			frame.type === "panel.lines" ||
			(frame.type === "event" && frame.event.type === "application.error")
		) {
			this.recordValue(frame, cwd);
		}
	}

	/** Indexes every string value inside `value` against `cwd`. */
	recordValue(value: unknown, cwd: string): void {
		for (const text of strings(value)) {
			if (!/[:\\/]/.test(text)) continue;
			for (const { url } of markdownReferences(text.slice(0, MAX_SCANNED_CHARS), cwd)) this.add(url);
		}
	}

	private add(url: string): void {
		if (url.length > MAX_TARGET_CHARS) return;
		this.urls.delete(url);
		this.urls.add(url);
		const path = url.startsWith("file:") ? referenceLocation(url)?.path : undefined;
		if (path) this.files.add(path);
		while (this.urls.size > MAX_TARGETS) {
			const oldest = this.urls.values().next().value as string;
			this.urls.delete(oldest);
		}
		if (this.files.size > MAX_TARGETS) this.files.delete(this.files.values().next().value as string);
	}

	/** Whether `target` is a link or file the client was shown: the URL itself or the same file, at any position. */
	shows(target: string): boolean {
		if (!URL.canParse(target)) return false;
		const { href, protocol } = new URL(target);
		if (protocol !== "file:") return this.urls.has(target) || this.urls.has(href);
		const path = referenceLocation(target)?.path;
		return !!path && this.files.has(path);
	}
}

export interface OpenPorts {
	sent: SentText;
	notices: ReferenceNotices;
	/** Lazily scans the current session's full message/tool texts when a click misses cached frame previews. */
	scanSession?: () => void;
}

/** Opens `target`, or hands a terminal editor back; refuses a target the host never sent. */
export async function openForClient(ports: OpenPorts, target: string): Promise<TerminalResponseData<"open">> {
	if (!ports.sent.shows(target)) ports.scanSession?.();
	if (!ports.sent.shows(target))
		throw new Error("Only links and files shown in this session open from the terminal UI.");
	let run: { command: string; args: string[] } | undefined;
	let opened: Promise<void> | undefined;
	openItemLink(target, (url) => {
		opened = openReferenceWith(ports.notices, url, async (invocation) => {
			run = { command: invocation.command, args: [...invocation.args] };
		});
	});
	await opened;
	return run ? { run } : {};
}
