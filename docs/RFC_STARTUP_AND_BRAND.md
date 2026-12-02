---
status: Accepted
confidence: High for the current-state findings (each traced to source); medium for IDE-browser routing in Cursor, Windsurf and JetBrains (not run live)
question: How should Octocode look, move and open things, from the first screen on?
---

# RFC: Startup screen, brand, states and opening links

Octocode's first screen is about 40 rows of mixed status, repeated warnings and doubled marks; one state has up to four colours across surfaces; the brand purple is hard-coded for dark themes; links and files open through three unrelated deciders. This RFC sets one brand, one state language, one warnings list and one open policy, and shrinks startup to about 11 rows.

## Summary

| Area        | Decision                                                                                                                                                                                                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Brand       | Name stays **Octocode**. A new two-row lowercase `octocode` wordmark with an octopus mark replaces `OCTOCODE AGENT`. Brand colours become theme tokens (`brandStart`, `brandMid`, `brandEnd`, `brandGlow`) in every terminal theme and in the web page.                                                                                               |
| Startup     | About 11 rows: wordmark, one identity line, backlog line, one status strip, one warnings summary with at most two critical warnings. Everything else behind `ctrl+o` and `/warnings`.                                                                                                                                                                 |
| States      | Shapes stay `○ ⏺ ◐ ◉ ⊗ ⊘`. One colour per state on every surface: running green, needs-you yellow, failed and stopped red, idle and queued grey, done a settled green. Colours are short gradients, never a brightness pulse.                                                                                                                         |
| Motion      | Every interval comes from `MOTION`; the banner gets its own token; reduced motion and unfocused terminals are honoured everywhere.                                                                                                                                                                                                                    |
| Notices     | One mark per notice; consecutive notices share one gap.                                                                                                                                                                                                                                                                                               |
| `/warnings` | One per-session warnings registry. `/warnings` opens a web page listing every warning with its fix; it prints the list in the terminal when no page opens.                                                                                                                                                                                            |
| Opening     | One open policy for files and URLs: in an IDE terminal, files open in the IDE at the line; URLs open in the default browser and are also printed as a clickable link, which VS Code opens in its built-in browser. Over remote VS Code, URLs reach the local editor. Elsewhere, the system default app; over SSH or headless, the address is printed. |

```mermaid
flowchart LR
  T["Brand tokens"] --> S["Startup screen"]
  T --> L["State lights and motion"]
  R["Warnings registry"] --> S
  R --> W["/warnings page"]
  O["Open policy"] --> W
```

## Problem

### Startup is too dense

The screen in the report shows, in order: banner (2 rows), the beta notice, a backlog line, the resource table (6 to 8 rows), a legend, two duplicate-skill lines and five notices, each after a blank line. Producers:

| Block                | Owner                                                                                          | Problem                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Beta notice          | `octocode/ui/banner.ts` (`noticeLine`)                                                         | `BETA version ; please assign issues here`: stray `;`, wrong verb                           |
| Resource table       | `modes/interactive/interactive-mode/loaded-resources.ts`, `loaded-row.ts`, `discovery-rows.ts` | Duplicates mark the Skills row as needing action though nothing needs action                |
| Legend               | `theme/page-kit.ts` `legend`                                                                   | Explains marks on every start                                                               |
| Duplicate skills     | `core/discovery/context-view.ts` and `discovery-rows.ts` `startupWarnings`                     | The same fact three times (row, "58 duplicate", "1 duplicate")                              |
| Notices              | `modes/interactive/interactive-mode/display.ts`                                                | Label `⚠ ▲` (state glyph plus tone mark); a blank line before every notice                  |
| MCP failure          | `packages/mcp/src/report.ts`                                                                   | Repeats the MCP row's failure in 3 to 4 rows, after the first frame                         |
| Ignored settings key | `core/settings-manager/ignored-keys.ts`                                                        | Flagged `web.workspaces`, a key the web page writes itself (fixed: the schema now lists it) |
| Security, crash      | `octocode/guard/registry.ts`, `interactive-mode/startup.ts`                                    | The only actionable notices sit below routine ones                                          |

### States and motion disagree across surfaces

| State     | Footer light | Tool rows  | Agent rows         | Phase line   | Notice marks          |
| --------- | ------------ | ---------- | ------------------ | ------------ | --------------------- |
| running   | green        | grey       | warning↔grey pulse | grey braille | accent                |
| needs you | yellow `◐`   | yellow `◐` | yellow `◐`         | accent `◇`   | yellow `◇`, breathing |
| done      | grey `◉`     | green `◉`  | green `◉`          |              | green `✓`, glow       |
| stopped   | red          | red        | red                |              | yellow                |

Sources: `theme/status.ts` (`STATE_COLOR`, `LIGHT_COLOR`, `stateMark`), `octocode/render/motion.ts` (`TOOL_LIGHT_COLOR`), `octocode/team/panel/light.ts` (pulse), `octocode/ui/phase-line-view.ts` (own spinner).

The banner animates at 32 ms frames (`octocode/ui/chrome.ts`), outside `MOTION`; the shared clock runs at its fastest subscriber, so everything repaints at that rate during the reveal. The terminal title animates as `info`, ignoring reduced motion.

### Brand colour is hard-coded

`chrome.ts` mixes the theme accent with five fixed dark-theme purples and a near-white glow. On light themes the gradient fades toward white; on colour-blind themes it turns pink-lavender, against their palette.

### Warnings have no home

Each source prints its warning once. Only warning- and error-level notices reach the web page, as a 50-entry activity feed that drops repeats within 10 s and is not saved. The web launch accepts only the `board`, `backlog` and `activity` views (`contracts/src/daemon-access.ts` `launchHash`).

### Opening has three policies

`resolveReferenceOpener` (`modes/interactive/reference-launcher.ts`) opens files in the IDE; `planOpen` (`octocode/browser/host-opener.ts`) handles SSH only for item links; `web.window` (`octocode/browser/app-window.ts`) decides `/web`. HTTP links in `reference-opener.ts`, fullscreen clicks in `tui-renderer.ts`, login dialogs and MCP sign-in call the system opener directly.

## Design

### 1. Brand

- **Tokens.** Add optional `brandStart`, `brandMid`, `brandEnd`, `brandGlow` to the theme schema (`theme/theme-schema.ts`, `theme-tokens.ts`) and to all seven theme files. Absent tokens fall back to `accent`, `borderAccent`, `mdLink`.

  | Theme                     | start     | mid       | end       | glow      |
  | ------------------------- | --------- | --------- | --------- | --------- |
  | octocode-dark, dark       | `#8B5CF6` | `#A855F7` | `#D8B4FE` | `#FAF5FF` |
  | octocode-light, light     | `#5B21B6` | `#6D28D9` | `#8B5CF6` | `#A78BFA` |
  | octocode-colorblind       | `#B0568A` | `#CC79A7` | `#E3A9C8` | `#F5DCEA` |
  | octocode-colorblind-light | `#7A1F58` | `#A02C74` | `#C0548F` | `#D98AB5` |
  | octocode-ansi             | 5         | 13        | 13        | bold      |

  `themeRamp` reads only these tokens; the `PURPLE_*` constants go. Banner, working spinner and wordmark share the ramp.

- **Wordmark.** Two rows of half-block art: an octopus mark and lowercase `octocode`, narrower than today's art. Narrow terminals get the plain name, as now.
- **Identity line** (replaces the beta notice): `v<version> beta · <model> · <cwd> · report issues: <url>`, shortened by width.
- **Web page.** The same four tokens become CSS variables in `packages/webview/src/styles`; the page's header uses the wordmark and the ramp.
- **Copy.** Notices say what is wrong and the one command that fixes it; no "please", no trailing "Run X to fix." on its own line.

### 2. Startup screen

```text
 ▄▀▀▄ █▀█ █▀▀ ▀█▀ █▀█ █▀▀ █▀█ █▀▄ █▀▀
 ▀▄▄▀ █▄█ █▄▄  █  █▄█ █▄▄ █▄█ █▄▀ ██▄
 v0.9 beta · claude-opus-5-5 · ~/code/octocodecode · report issues: github.com/bgauryy/octocodecode/issues
 Backlog ◻ 2 to do · ⧗ 45 proposed · ◆ 3 epics · ✓ 61 done
 Context ⚠ 1 · Skills ✓ 17 · MCP ✗ 2/4 · Model ✓ · Settings ✓ · Harness ✓ 3
 ⚠ 5 warnings · /warnings · ctrl+o details
   ✗ browser MCP: @octocodeai/octocode-chrome-devtools is not installed · /mcp
   ⚠ 47 items off until checked · /security
```

Rules:

- The status strip is one line; `ctrl+o` expands it to today's aligned table, legend omitted.
- Duplicates are not warnings: they show as a count in the expanded Skills row and in `/warnings` as info.
- The summary counts every registry entry of warning or error severity; the two shown are the most severe, actionable ones (error before warning, then newest).
- Late warnings (MCP, tmux, version) update the summary in place. The summary lives in the live region below the scrollback, so the header never changes after its first frame.
- Info notices that are not warnings (team FYI, update available) keep their own rows in the transcript.

### 3. States, colours and motion

| State        | Glyph | Colour                                                      | Motion                                                                              |
| ------------ | ----- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| idle, queued | `○`   | `dim`                                                       | none                                                                                |
| running      | `⏺`   | green ramp (`success` → a brighter green)                   | the colour steps along the ramp at spinner cadence; reduced motion: solid `success` |
| needs you    | `◐`   | `warning`                                                   | none                                                                                |
| done         | `◉`   | `success`, settling to a dimmer green over `MOTION.flashMs` | settle once                                                                         |
| failed       | `⊗`   | `error`                                                     | none                                                                                |
| stopped      | `⊘`   | `error`                                                     | none                                                                                |

- One function owns a light's glyph and colour (`theme/status.ts`); footer, tool rows, agent rows, work rows, phase line and page badges call it. `TOOL_LIGHT_COLOR` and the agent-row pulse go.
- `STATE_COLOR.stopped` becomes `error`; the phase line uses `LIGHT_GLYPH.waiting` in `warning`.
- A colour ramp never changes brightness up and down: no breathing, no pulse.
- **Motion tokens.** Add `MOTION.bannerFrameMs = 64` and cap the reveal at 600 ms; every interval in UI code reads `MOTION`. The terminal title animation becomes `decor`. One spinner on screen: the phase line draws the working spinner's frames, not its own set.
- **Notices.** One mark: `⚠` warning, `✗` error, `✓` success; the tone marks stay for transcript tone only. Consecutive notices share one blank line.

### 4. Warnings registry and `/warnings`

- **Contract** (`packages/contracts/src/warnings.ts`):

  ```ts
  interface WarningEntry {
  	id: string; // stable per cause, e.g. "mcp:browser", "settings:ignored:<file>"
  	source:
  		| "settings"
  		| "skills"
  		| "prompts"
  		| "features"
  		| "themes"
  		| "mcp"
  		| "security"
  		| "crash"
  		| "context"
  		| "routing"
  		| "terminal"
  		| "notice";
  	severity: "error" | "warning" | "info";
  	title: string;
  	detail: string[];
  	fix?: { command?: string; url?: string };
  	firstSeen: number;
  	lastSeen: number;
  	count: number;
  	resolved?: boolean;
  }
  ```

- **Owner.** `core/application/warnings.ts`: a per-session registry next to `ApplicationActivities`, with `report(entry)`, `resolve(id)`, `list()` and a change event. Reporting the same `id` again updates `lastSeen` and `count`.
- **Reporters** stay in their owners and call the registry: startup warnings, resource diagnostics, settings diagnostics, security gates, crash notice, MCP problems (through the MCP package's existing callback), context and skill budgets, weak-tier routing, and every `ui_notice` of warning or error level.
- **Web.** A `warnings` view in `packages/webview` grouped by severity, each entry with its detail and fix; it updates live. `launchHash` accepts `warnings`; the view unions in `octocode/workspace/command.ts`, `web-daemon/open.ts` and `remote/register.ts` widen; a session route serves the list.
- **Command.** `/warnings` opens the page at `view=warnings` through the open policy. When no page opens (SSH, headless, daemon down), it prints the list in the terminal from the same formatter.

### 5. Open policy

One owner, `coding-agent/src/octocode/open/`, decides; `common/src/open-target.ts` stays the operating-system primitive.

```ts
type OpenKind = "file" | "url" | "auth";
interface OpenRequest {
	target: string;
	kind: OpenKind;
	line?: number;
	column?: number;
}
type OpenOutcome =
	| { via: "ide"; ide: string }
	| { via: "system" | "app-window" | "editor" }
	| { via: "printed"; notice: string };
function planOpen(request: OpenRequest, host: OpenerHost): OpenPlan; // pure
function openTarget(request: OpenRequest, host?: OpenerHost): Promise<OpenOutcome>;
```

| Target              | VS Code, Cursor (local)                                                                        | VS Code over remote                                          | JetBrains terminal                                                 | Plain terminal                                                | SSH or headless |
| ------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------- | --------------- |
| file[:line]         | IDE CLI `-r -g file:line`                                                                      | remote CLI `-g`                                              | `idea --line N path` when a known launcher is on PATH, else system | GUI CLI on PATH, else system app (never runs a script or app) | prompt editor   |
| local or remote URL | default browser, plus a printed clickable link (a click in VS Code opens its built-in browser) | remote CLI `--openExternal url` (opens on the local machine) | default browser                                                    | default browser (`/web`: `web.window`)                        | printed address |
| sign-in (`auth`)    | default browser                                                                                | `--openExternal`                                             | default browser                                                    | default browser                                               | printed address |

- URL schemes: `http`, `https`, `mailto` only. Paths starting with `-` are refused.
- `/web` and `/warnings` pass only the one-time door URL; a printed code is registered as a secret first, as today.
- `OCTOCODE_OPEN_BROWSER=0` prints instead of opening.
- Call sites that move: `reference-opener.ts` (http and file), `tui-renderer.ts` fullscreen click, `reference-actions.ts`, `editor-diff.ts`, `app-window.ts` default, `web-daemon/open.ts` and `launcher.ts` (every `/web` open, not only items), login dialogs, MCP sign-in (injected through the MCP package's `openUrl` option, since it may not import coding-agent).

## Alternatives considered

| Option                                                         | Why not                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Keep the table, only cut noise (~20 rows)                      | Still the densest part of the screen; the user asked for about 11 rows          |
| `⏺` for every state, colour only                               | Unreadable without colour; the user chose shapes with colour                    |
| VS Code bridge extension to open pages in the built-in browser | Install step and a second codebase; a printed link does the same with one click |
| Warnings page from the activity feed                           | Feed drops repeats, keeps 50 entries and has no fix field                       |

## Rollout

Independent workstreams, each with its own files:

| Workstream                                        | Files                                                                                                                                                                                                                       | Depends on                           |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Brand tokens, wordmark, identity line, web tokens | `theme/*.json`, `theme/theme-schema.ts`, `theme-tokens.ts`, `octocode/ui/banner.ts`, `octocode/ui/chrome.ts`, `octocode/ui/backlog-status.ts`, `packages/webview/src/styles/`                                               |                                      |
| States, colours, motion                           | `packages/tui/src/tokens/`, `theme/status.ts`, `octocode/render/motion.ts`, `octocode/team/panel/`, `octocode/ui/phase-line-view.ts`, `octocode/ui/terminal-title.ts`, ask dialog marks                                     |                                      |
| Warnings registry and `/warnings`                 | `packages/contracts/src/warnings.ts`, `daemon-access.ts`, `core/application/`, `packages/webview/src/app/live/`, `octocode/workspace/command.ts`, `octocode/remote/register.ts`, `octocode/web-daemon/open.ts` (view union) |                                      |
| Compact startup and notices                       | `interactive-mode/loaded-resources.ts`, `loaded-row.ts`, `discovery-rows.ts`, `startup.ts`, `display.ts`, `session-ui.ts`, `packages/mcp/src/report.ts`, `octocode/guard/` notice                                           | Warnings registry                    |
| Open policy                                       | `octocode/open/`, `reference-*.ts`, `tui-renderer.ts`, `editor-diff.ts`, `octocode/browser/`, `web-daemon/open.ts`, `launcher.ts`, login dialogs, MCP `openUrl`                                                             | Warnings registry (shares `open.ts`) |

## Verification

- Startup renders at most 11 rows at 120 columns with the screenshot's inputs, and every warning from that screen is in `/warnings`.
- A light's glyph and colour for a state are identical on every surface (one table-driven test over all surfaces).
- Every theme's brand ramp keeps at least 3:1 contrast against its background.
- No UI interval outside `MOTION`; reduced motion freezes banner, lights and title.
- `planOpen` table tests for each host and target; a dash-leading path, a `file:` URL and a control character are refused at every entry point.
- `/warnings` opens `#warnings`; over SSH it prints the list and opens nothing.
- Full native, core and e2e suites pass after the wave.

## Risks

- Many tests pin exact startup and notice strings; they change with the contract, never to hide a behaviour change.
- Hidden VS Code CLI flags (`--openExternal`) may change: they run with a timeout and fall back to the system opener.
- Whether a VS Code click opens a link in the built-in browser depends on the user's VS Code settings; Octocode does not promise it.
- Moving warnings into a registry must not drop a warning that prints today; the inventory test guards it.
