import { memo, useState } from "react";
import { TextFold } from "../ui/LongText.tsx";
import { useCopy, useStickToBottom } from "../hooks.ts";
import { plural } from "../model/format.ts";
import { ArrowDownIcon, CheckIcon, CopyIcon, TerminalIcon, WrapIcon } from "../ui/icons.tsx";
import { Button, cx, Spinner } from "../ui/primitives.tsx";
import type { TerminalEntry } from "./model.ts";
import { Elapsed } from "./RunIndicator.tsx";
import { StatusGlyph, statusBadgeProps } from "./StatusGlyph.tsx";

/**
 * Tool calls as a terminal transcript, oldest first, pinned to the newest line while the reader stays at the bottom.
 * Read-only: commands run in the agent's session under the host's permissions, never from this page.
 */
export function TerminalTranscript({ entries, live = true }: { entries: readonly TerminalEntry[]; live?: boolean }) {
	const last = entries.at(-1);
	const scrollKey = last ? `${entries.length}:${last.id}:${last.status}:${last.output.length}` : "0";
	const { ref: log, atBottom, jump } = useStickToBottom<HTMLOListElement>(scrollKey);
	const [wrap, setWrap] = useState(true);
	const [copied, copy] = useCopy(() =>
		entries.map((entry) => `$ ${entry.command}${entry.output ? `\n${entry.output}` : ""}`).join("\n\n"),
	);
	const running = live ? entries.filter((entry) => entry.status === "running").length : 0;

	return (
		<div className="terminal">
			<div className="terminal-bar">
				<span className="terminal-dots" aria-hidden="true">
					<span />
					<span />
					<span />
				</span>
				<TerminalIcon size={14} />
				<span className="terminal-title">
					{plural(entries.length, "command")}
					{running ? ` · ${running} running` : ""}
				</span>
				<Button
					size="sm"
					variant="ghost"
					icon={<WrapIcon />}
					aria-pressed={wrap}
					onClick={() => setWrap((value) => !value)}
				>
					Wrap lines
				</Button>
				<Button
					size="sm"
					variant="ghost"
					icon={copied === "copied" ? <CheckIcon /> : <CopyIcon />}
					onClick={copy}
					disabled={!entries.length}
				>
					{copied === "copied" ? "Copied" : copied === "failed" ? "Copy unavailable" : "Copy transcript"}
				</Button>
			</div>
			{entries.length ? (
				<ol
					ref={log}
					className={cx("terminal-body", wrap && "is-wrapped")}
					role="log"
					aria-label="Terminal transcript"
					aria-live="off"
				>
					{entries.map((entry) => (
						<TerminalLine key={entry.id} entry={entry} live={live} />
					))}
				</ol>
			) : (
				<div className="terminal-body terminal-empty">
					<p>No commands yet</p>
					<p className="terminal-muted">Tool calls from this session appear here as they run.</p>
				</div>
			)}
			{!atBottom && (
				<Button size="sm" variant="primary" className="terminal-jump" icon={<ArrowDownIcon />} onClick={jump}>
					Jump to latest
				</Button>
			)}
		</div>
	);
}

const TerminalLine = memo(function TerminalLine({ entry, live }: { entry: TerminalEntry; live: boolean }) {
	const running = live && entry.status === "running";
	const badge = statusBadgeProps(entry.status);
	return (
		<li className={`terminal-entry ${badge.token.className}`} data-status={badge.state}>
			<div className="terminal-prompt">
				<span className="prompt-symbol" aria-hidden="true">
					❯
				</span>
				<span className="terminal-command">{entry.command}</span>
				<span className="terminal-status">
					{running ? <Spinner size={10} /> : <StatusGlyph status={entry.status} />}
					{running ? (
						<Elapsed since={entry.at} prefix="running · " />
					) : entry.status === "running" ? (
						<span>last reported: running</span>
					) : (
						<span>{entry.status}</span>
					)}
				</span>
			</div>
			{entry.output && (
				<TextFold text={entry.output} label="Output">
					<pre className="terminal-output">{entry.output}</pre>
				</TextFold>
			)}
		</li>
	);
});
