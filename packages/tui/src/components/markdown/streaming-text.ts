import type { Component } from "../../tui.ts";
import { renderChanged, trackRenderChanges } from "../../tui/render-signal.ts";
import { softWrapSpaceMark } from "../../utils/row-marks.ts";
import { flattenLines, wrapTextWithAnsi } from "../../utils/wrap.ts";
import { fitHorizontalPadding, frameContentRows } from "../../utils.ts";

/**
 * The framed rows of a source's finished lines (all text up to its last line break) at one width, with the soft-wrap
 * mark of the render that wrapped them (scroll-view content marks rows broken at a space).
 */
interface Settled {
	width: number;
	mark: string;
	rawPrefix: string;
	source: string;
	rows: string[];
}

/**
 * A source transform that reads a streaming source in order and keeps what earlier lines set (an open code fence, a
 * name already annotated): `commit` maps finished lines (text that ends at a line break) and keeps their state for
 * the lines after them; `peek` maps the unfinished last line and keeps nothing. Both return text whose line breaks
 * are the source's own (a transform may split a line, never join two).
 */
export interface StreamingTransform {
	commit(lines: string, availableWidth: number): string;
	peek(line: string, availableWidth: number): string;
}

/** Starts a `StreamingTransform` for a source read from its first line. */
export interface ResumableTransform {
	start(): StreamingTransform;
}

/**
 * Markdown source shown as plain wrapped text while it streams: no lexing, no Markdown rendering. An append re-wraps
 * only the text after the last line break it had already wrapped, so a frame costs the length of the unfinished line,
 * not of the reply. Render the finished text with `Markdown`.
 */
export class StreamingText implements Component {
	private text: string;
	private readonly paddingX: number;
	private readonly style: ((line: string) => string) | undefined;
	private readonly transform: ((text: string, availableWidth: number) => string) | undefined;
	private readonly resumable: ResumableTransform | undefined;
	private session: StreamingTransform | undefined;
	private settled: Settled | undefined;
	private cached: { text: string; width: number; mark: string; lines: string[] } | undefined;

	/**
	 * `style` colours each source line before it wraps; `transform` maps the source (for example, sanitizes it) with the
	 * width available for content, and the result is wrapped. A plain function maps the whole source on every render
	 * unless `incrementalTransform` says it maps each line on its own (plain terminal sanitization, say); a
	 * `ResumableTransform` maps only the lines added since the last render.
	 */
	constructor(
		text: string,
		paddingX: number,
		style?: (line: string) => string,
		transform?: ((text: string, availableWidth: number) => string) | ResumableTransform,
		incrementalTransform = false,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.style = style;
		if (typeof transform === "function") {
			this.transform = transform;
			if (incrementalTransform) this.resumable = { start: () => ({ commit: transform, peek: transform }) };
		} else this.resumable = transform;
	}

	setText(text: string): void {
		if (text === this.text) return;
		this.text = text;
		this.cached = undefined;
		renderChanged(this);
	}

	invalidate(): void {
		this.settled = undefined;
		this.cached = undefined;
		renderChanged(this);
	}

	render(width: number): string[] {
		const mark = softWrapSpaceMark();
		if (this.cached?.text === this.text && this.cached.width === width && this.cached.mark === mark)
			return this.cached.lines;
		const paddingX = fitHorizontalPadding(width, this.paddingX);
		const contentWidth = Math.max(1, width - paddingX * 2);
		const tabs = (source: string): string => source.replace(/\t/g, "   ");
		const wrap = (text: string): string[] =>
			frameContentRows(
				text
					.split("\n")
					.flatMap((line) => wrapTextWithAnsi(this.style && line ? this.style(line) : line, contentWidth)),
				width,
				paddingX,
			);
		let lines: string[];
		if (this.resumable) {
			if (!this.text.trim()) {
				lines = [];
			} else {
				let settled = this.settled;
				if (!settled || settled.width !== width || settled.mark !== mark || !this.text.startsWith(settled.rawPrefix)) {
					settled = { width, mark, rawPrefix: "", source: "", rows: [] };
					this.session = this.resumable.start();
				}
				const session = this.session!;
				const tail = this.text.slice(settled.rawPrefix.length);
				// Split the source, not what the transform returns: a transform may turn a lone CR into a line break.
				const end = tail.lastIndexOf("\n") + 1;
				if (end > 0) {
					const finished = tabs(session.commit(tail.slice(0, end), contentWidth));
					const added = wrap(finished.endsWith("\n") ? finished.slice(0, -1) : finished);
					flattenLines(added);
					for (const row of added) settled.rows.push(row);
					settled.rawPrefix = this.text.slice(0, settled.rawPrefix.length + end);
				}
				this.settled = settled;
				lines = settled.rows.concat(wrap(tabs(session.peek(tail.slice(end), contentWidth))));
			}
		} else {
			const source = tabs(this.transform?.(this.text, contentWidth) ?? this.text);
			if (!source.trim()) lines = [];
			else {
				let settled = this.settled;
				if (!settled || settled.width !== width || settled.mark !== mark || !source.startsWith(settled.source))
					settled = { width, mark, rawPrefix: "", source: "", rows: [] };
				const end = source.lastIndexOf("\n") + 1;
				if (end > settled.source.length) {
					const added = wrap(source.slice(settled.source.length, end - 1));
					flattenLines(added);
					for (const row of added) settled.rows.push(row);
					settled.source = source.slice(0, end);
				}
				this.settled = settled;
				lines = settled.rows.concat(wrap(source.slice(end)));
			}
		}
		this.cached = { text: this.text, width, mark, lines };
		return lines;
	}
}

trackRenderChanges(StreamingText.prototype);
