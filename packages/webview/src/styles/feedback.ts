import { DARK_THEME_TOKENS } from "@octocodeai/octocode-contracts";

const DARK = DARK_THEME_TOKENS.vars;

/** Loaders and run state, file edit diffs, the terminal transcript and print styles. */
export const FEEDBACK_CSS = `/* Loaders and run state */
.spinner { display: inline-block; flex-shrink: 0; border: 2px solid color-mix(in srgb, currentColor 25%, transparent); border-top-color: currentColor; border-radius: 50%; animation: spin .7s linear infinite; }
.btn.is-loading { cursor: progress; opacity: .85; }
.skeleton { display: grid; gap: 12px; }
.skeleton-line { display: block; border-radius: var(--radius-sm); background: linear-gradient(90deg, var(--surface-3) 20%, color-mix(in srgb, var(--accent) 10%, var(--surface-2)) 50%, var(--surface-3) 80%); background-size: 220% 100%; }
.skeleton-line, .pf-skel { animation: skeleton-shimmer 1.6s var(--ease) infinite; }
.skeleton-card { display: grid; gap: 8px; padding: 14px; border: 1px solid var(--border-soft); border-radius: var(--radius); background: var(--surface); }
.skeleton-list { display: grid; gap: 10px; }
.skeleton-board .column { min-height: 240px; }
@keyframes skeleton-shimmer { from { background-position: 100% 50%; } to { background-position: -100% 50%; } }
.view-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.segmented button .icon { opacity: .8; }
.run-indicator { --run-tone: var(--accent); display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; column-gap: 12px; min-width: 0; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--run-tone) 28%, var(--border)); border-inline-start: 3px solid var(--run-tone); border-radius: var(--radius); background: color-mix(in srgb, var(--run-tone) 6%, var(--surface)); font-size: var(--fs-sm); transition: background-color var(--motion-fast) var(--ease), border-color var(--motion-fast) var(--ease); }
.run-indicator:is(.phase-waiting, .phase-retrying, .phase-stalled), .run-indicator:has(.run-stage .mark-waiting) { --run-tone: var(--warning); }
.run-indicator.is-stale { --run-tone: var(--text-3); background: var(--surface-2); }
.run-stage { display: flex; grid-column: 1; grid-row: 1; align-items: flex-start; min-width: 0; gap: 8px; }
.run-stage > .state-mark { margin-block-start: 2px; color: var(--run-tone); }
.run-stage .mark-waiting { animation: none; }
.run-label { font-weight: 600; overflow-wrap: anywhere; }
.run-detail { grid-column: 1 / -1; min-width: 0; margin-block-start: 3px; padding-inline-start: 22px; color: var(--text-2); overflow-wrap: anywhere; }
.run-meta { display: flex; grid-column: 2; grid-row: 1; flex-wrap: wrap; justify-content: flex-end; align-items: baseline; gap: 2px 8px; padding-block-start: 1px; color: var(--text-2); font-size: var(--fs-xs); }
.run-elapsed, .elapsed { color: var(--text-2); font-variant-numeric: tabular-nums; font-weight: 400; }
.run-elapsed { min-width: 3ch; text-align: end; white-space: nowrap; }
.thought-for { display: inline-flex; align-items: center; gap: 4px; color: var(--accent); font-size: var(--fs-xs); font-weight: 500; }

/* File edit diffs */
.diff-view { display: grid; gap: 8px; }
.diff-file { margin: 0; overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius); }
.diff-header { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-bottom: 1px solid var(--border-soft); background: var(--surface-2); font-size: var(--fs-xs); }
.diff-stat { margin-left: auto; font: 12px var(--mono); }
.diff-add-count { color: var(--success); } .diff-del-count { color: var(--danger); }
.diff-body { display: grid; margin: 0; max-height: 360px; overflow: auto; font: 12px/1.55 var(--mono); }
.diff-body > span { padding: 0 10px; white-space: pre; }
.diff-add { background: color-mix(in srgb, var(--success) 12%, transparent); color: var(--success); }
.diff-del { background: color-mix(in srgb, var(--danger) 12%, transparent); color: var(--danger); }
.diff-hunk { color: var(--tool); background: var(--surface-2); }
.diff-meta { color: var(--text-3); }

/* Canonical semantic state glyphs & badges */
.status-glyph { display: inline-flex; align-items: center; justify-content: center; font-family: var(--mono); line-height: 1; flex-shrink: 0; }
.status-badge { display: inline-flex; align-items: center; gap: 5px; font-size: var(--fs-xs); font-weight: 500; }
.status-badge.status-pending, .status-glyph.status-pending { color: var(--state-pending); }
.status-badge.status-running, .status-glyph.status-running { color: var(--state-running); }
.status-badge.status-done, .status-glyph.status-done { color: var(--state-done); }
.status-badge.status-stopped, .status-glyph.status-stopped { color: var(--state-stopped); opacity: .78; }
.status-badge.status-failed, .status-glyph.status-failed { color: var(--state-failed); }
.status-badge.status-not-run, .status-glyph.status-not-run { color: var(--state-not-run); }

/* Terminal transcript: dark in both themes, like the terminal it mirrors */
.terminal { position: relative; display: grid; overflow: hidden; border: 1px solid ${DARK["--border"]}; border-radius: var(--radius-lg); background: ${DARK["--bg"]}; color: ${DARK["--text"]}; box-shadow: var(--shadow-md); --term-dim: ${DARK["--text-3"]}; --term-accent: ${DARK["--accent"]}; --term-ok: ${DARK["--success"]}; --term-bad: ${DARK["--danger"]}; --term-warn: ${DARK["--warning"]}; --term-stopped: ${DARK["--text-2"]}; }
.terminal-bar { display: flex; align-items: center; gap: 8px; padding: 8px 10px 8px 14px; border-bottom: 1px solid ${DARK["--border-soft"]}; background: ${DARK["--surface"]}; color: var(--term-dim); font-size: var(--fs-xs); }
.terminal-bar .btn-ghost { color: var(--term-dim); }
.terminal-bar .btn-ghost:hover:not(:disabled) { background: ${DARK["--surface-3"]}; color: ${DARK["--text"]}; }
.terminal-bar .btn[aria-pressed=true] { background: ${DARK["--accent-soft"]}; border-color: ${DARK["--accent-line"]}; color: var(--term-accent); }
.terminal-title { margin-right: auto; font-family: var(--mono); }
.terminal-dots { display: inline-flex; gap: 6px; margin-right: 6px; }
.terminal-dots span { width: 10px; height: 10px; border-radius: 50%; background: ${DARK["--border"]}; }
.terminal-dots span:nth-child(1) { background: ${DARK["--danger"]}; } .terminal-dots span:nth-child(2) { background: ${DARK["--warning"]}; } .terminal-dots span:nth-child(3) { background: ${DARK["--success"]}; }
.terminal-body { display: grid; align-content: start; gap: 14px; margin: 0; padding: 14px 16px 18px; max-height: min(60vh, 560px); overflow: auto; list-style: none; font: 12.5px/1.6 var(--mono); }
.terminal-body:focus-visible { outline-offset: -2px; }
.terminal-entry { display: grid; gap: 4px; min-width: 0; }
.terminal-prompt { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.prompt-symbol { flex-shrink: 0; color: var(--term-accent); font-weight: 700; }
.terminal-command { min-width: 0; overflow-wrap: anywhere; color: ${DARK["--text"]}; font-weight: 600; }
.terminal-status { flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; margin-left: auto; color: var(--term-dim); font-size: var(--fs-xs); }
.terminal-entry .status-glyph { color: inherit; }
.status-pending .terminal-status { color: var(--term-dim); }
.status-done .terminal-status { color: var(--term-ok); }
.status-stopped .terminal-status { color: var(--term-stopped); opacity: .78; }
.status-stopped .prompt-symbol { color: var(--term-stopped); opacity: .78; }
.status-failed .terminal-status { color: var(--term-bad); }
.status-failed .prompt-symbol { color: var(--term-bad); }
.status-not-run .terminal-status { color: var(--term-warn); }
.status-not-run .prompt-symbol { color: var(--term-warn); }
.status-running .terminal-status { color: var(--term-accent); }
.terminal-entry .fold > summary { color: inherit; }
.terminal-output { margin: 0; padding-left: 18px; color: #c9d1d9; white-space: pre; overflow-x: auto; }
.terminal-body.is-wrapped .terminal-output { white-space: pre-wrap; overflow-wrap: anywhere; }
.terminal-empty { place-items: center; padding: 48px 16px; text-align: center; font-family: var(--font); }
.terminal-muted { color: var(--term-dim); font-size: var(--fs-sm); }
.feed-jump { position: fixed; right: 24px; bottom: 24px; z-index: 20; box-shadow: var(--shadow-md); }
.terminal-jump { position: absolute; right: 16px; bottom: 14px; box-shadow: var(--shadow-md); }

@keyframes fade-in { from { opacity: 0; } }
@keyframes pop-in { from { opacity: 0; translate: 0 -6px; scale: .99; } }

@media (max-width: 720px) {
	.overview { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
	.overview .metric { min-width: 0; padding: 8px; }
	.progress-summary { margin-left: 0; }
	.command-grid { grid-template-columns: 1fr; }
	.palette { top: 8px; }
}
@media (prefers-reduced-motion: reduce) {
	*, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
	.btn:active:not(:disabled), .card.is-lifted { translate: none; }
}
@media (forced-colors: active) {
	.badge, .btn, .card, .tab.active::after { border: 1px solid CanvasText; }
	.live-dot { background: CanvasText; forced-color-adjust: none; }
	.live-dot.is-paused { background: GrayText; }
	.skeleton-line, .pf-skel { background: none; border: 1px solid GrayText; }
	.spinner { border-color: GrayText; border-top-color: Highlight; }
	.status-icon path[stroke], .priority-icon path[stroke] { stroke: Canvas; }
	input:focus, select:focus, textarea:focus, .card:focus-within { outline: 2px solid Highlight; outline-offset: 2px; }
}
@media print {
	header.top { position: static; backdrop-filter: none; }
	.board { flex-wrap: wrap; overflow: visible; }
	.backdrop, .palette, .palette-trigger, .header-actions { display: none !important; }
}
`;
