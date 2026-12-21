import { DARK_THEME_TOKENS, LIGHT_THEME_TOKENS, formatThemeTokensCss } from "@octocodeai/octocode-contracts";

/** The colour tokens of each theme, written once: the system query and an explicit `data-theme` both apply them. */
const LIGHT_TOKENS = formatThemeTokensCss(LIGHT_THEME_TOKENS);
const DARK_TOKENS = formatThemeTokensCss(DARK_THEME_TOKENS);

/** Tokens, document base and the dialog reset. */
export const BASE_CSS = `
:root {${LIGHT_TOKENS}
	/* One state system: pending (backlog) is neutral, running (ongoing) is the accent, waiting is the warning, stopped is neutral and darker than pending. */
	--state-pending: var(--text-3); --state-running: var(--accent); --state-waiting: var(--warning); --state-done: var(--success); --state-failed: var(--danger); --state-stopped: var(--text-2); --state-not-run: var(--warning);
	--state-backlog: var(--state-pending); --state-todo: var(--text-2); --state-ongoing: var(--state-running); --state-qa: var(--state-waiting);
	--radius-sm: 6px; --radius: 8px; --radius-lg: 12px;
	/* The one type scale: nothing is smaller than 12px. Rules use these tokens, never a literal size. */
	--fs-xs: 12px; --fs-sm: 13px; --fs-md: 14px; --fs-lg: 16px; --fs-xl: 18px; --fs-2xl: 22px;
	--font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
	--mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
	--ease: cubic-bezier(.2, .8, .2, 1);
	--motion-fast: 120ms; --motion-pop: 160ms; --motion-panel: 220ms;
}
@media (prefers-color-scheme: dark) {
	:root {${DARK_TOKENS}	}
}
/* A chosen theme beats the system one: the same tokens at a higher specificity. */
:root[data-theme=light] {${LIGHT_TOKENS}}
:root[data-theme=dark] {${DARK_TOKENS}}

*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--text); font: var(--fs-md)/1.5 var(--font); -webkit-font-smoothing: antialiased; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; text-underline-offset: 2px; }
code, kbd, pre { font-family: var(--mono); }
code { font-size: var(--fs-xs); overflow-wrap: anywhere; }
h1, h2, h3, h4 { margin: 0; line-height: 1.25; }
ul, ol { margin: 0; padding: 0; list-style: none; }
p { margin: 0; }
/* Open dialogs are positioned and styled by their component class; drop the user-agent dialog box. */
dialog { inset: auto; width: auto; height: auto; margin: 0; padding: 0; border: 0; background: none; color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
::selection { background: var(--accent-soft); }
.icon { flex-shrink: 0; }
.muted { color: var(--text-2); overflow-wrap: anywhere; }
.nowrap { white-space: nowrap; }
.visually-hidden { position: absolute !important; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; }
.ref { font-family: var(--mono); font-size: var(--fs-xs); color: var(--text-3); font-weight: 500; white-space: nowrap; }
a.ref { color: var(--text-2); }
.count { display: inline-grid; place-items: center; min-width: 20px; height: 18px; padding: 0 6px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-size: var(--fs-xs); font-weight: 600; }
.kbd { display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 4px; border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 4px; background: var(--surface); color: var(--text-3); font-size: var(--fs-xs); font-weight: 600; line-height: 1; }

`;
