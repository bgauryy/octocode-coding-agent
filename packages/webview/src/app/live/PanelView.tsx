import type { KeyboardEvent } from "react";
import { useEffect, useRef } from "react";
import { parseSgr, type SgrStyle } from "./sgr.ts";

/** A key as the terminal's byte sequence, or undefined for one a panel never hears (a lone modifier, the browser's own). */
function terminalKey(
	event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "metaKey" | "shiftKey">,
): string | undefined {
	if (event.metaKey) return undefined;
	const named: Record<string, string> = {
		Enter: "\r",
		Escape: "\x1b",
		Tab: event.shiftKey ? "\x1b[Z" : "\t",
		Backspace: "\x7f",
		Delete: "\x1b[3~",
		ArrowUp: "\x1b[A",
		ArrowDown: "\x1b[B",
		ArrowRight: "\x1b[C",
		ArrowLeft: "\x1b[D",
		Home: "\x1b[H",
		End: "\x1b[F",
		PageUp: "\x1b[5~",
		PageDown: "\x1b[6~",
	};
	const mapped = named[event.key];
	if (mapped) return event.altKey ? `\x1b${mapped}` : mapped;
	if (event.key.length !== 1 && Array.from(event.key).length !== 1) return undefined;
	if (event.ctrlKey) {
		const code = event.key.toLowerCase().charCodeAt(0);
		return code >= 97 && code <= 122 ? String.fromCharCode(code - 96) : undefined;
	}
	return event.altKey ? `\x1b${event.key}` : event.key;
}

const css = (style: SgrStyle) => ({
	color: style.color,
	backgroundColor: style.background,
	fontWeight: style.bold ? 700 : undefined,
	opacity: style.dim ? 0.6 : undefined,
	fontStyle: style.italic ? ("italic" as const) : undefined,
	textDecoration:
		[style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ") || undefined,
});

const CELL = { width: 8, height: 17 } as const;

/**
 * A panel the host renders: its rows drawn with colour and style from SGR only. The panel takes keyboard focus and forwards
 * keys as terminal sequences, and reports the cells its body has; it executes nothing itself.
 */
export function PanelView({
	title,
	lines,
	onKey,
	onSize,
}: {
	title?: string;
	lines: readonly string[];
	onKey: (data: string) => void;
	onSize: (width: number, height: number) => void;
}) {
	const body = useRef<HTMLDivElement>(null);
	const size = useRef(onSize);
	useEffect(() => {
		size.current = onSize;
	}, [onSize]);
	useEffect(() => {
		const element = body.current;
		if (!element) return;
		element.focus();
		const report = () => {
			const width = Math.floor(element.clientWidth / CELL.width) || 80;
			const height = Math.floor(element.clientHeight / CELL.height) || 24;
			size.current(Math.max(1, width), Math.max(1, height));
		};
		report();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(report);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	return (
		<section className="panel-view" aria-label={title ?? "Extension panel"}>
			{title ? <h3>{title}</h3> : null}
			<div
				ref={body}
				// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a terminal surface: styled rows that take keys, not a text field
				role="textbox"
				aria-multiline="true"
				aria-readonly="true"
				aria-label={title ?? "Extension panel"}
				tabIndex={0}
				style={{
					fontFamily: "monospace",
					whiteSpace: "pre",
					overflow: "auto",
					outline: "none",
					lineHeight: `${CELL.height}px`,
				}}
				onKeyDown={(event) => {
					const data = terminalKey(event);
					if (data === undefined) return;
					event.preventDefault();
					onKey(data);
				}}
			>
				{lines.map((line, row) => (
					// oxlint-disable-next-line react/no-array-index-key -- rows have no identity beyond their position
					<div key={row} data-row={row}>
						{parseSgr(line).map((run, at) => (
							// oxlint-disable-next-line react/no-array-index-key -- runs have no identity beyond their position
							<span key={at} style={css(run.style)}>
								{run.text}
							</span>
						))}
						{"\u200b"}
					</div>
				))}
			</div>
		</section>
	);
}
