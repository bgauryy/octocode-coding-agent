# Customize Octocode with themes

Themes control the colors Octocode uses in interactive mode and HTML exports. By default, Octocode follows your terminal's appearance with `octocode-light` and `octocode-dark`. You can also choose `system` to use your terminal's colors, `octocode-colorblind` (a dark palette), the legacy `light` and `dark` palettes, or a custom theme.

```mermaid
flowchart TD
    A[Theme chosen by] --> B{"--use-theme given?"}
    B -- yes --> T[that theme, this run only]
    B -- no --> C{"theme setting"}
    C -- "name" --> N[that theme]
    C -- "light/dark" --> D["terminal appearance picks one"]
    C -- unset --> S["octocode-light/octocode-dark: follows terminal appearance"]
```

| Way to choose | Example                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------- |
| Picker        | `/settings` → **Interface and session** → **Theme**                                           |
| Setting       | `{ "theme": "octocode-dark" }` or `{ "theme": "octocode-light/octocode-dark" }` (light first) |
| One run       | `octocode --use-theme octocode-light` (`--no-themes` skips theme discovery)                   |

## Use your terminal's colors

The optional `system` theme builds Octocode's colors from your terminal's theme, so Octocode matches the terminal instead of bringing its own palette:

- Octocode queries the terminal's default foreground and background colors and its 16 ANSI colors.
- Each Octocode color takes its hue from one ANSI color, for example errors from red and links from blue.
- Octocode sets each color's lightness so that it stands out from the background by a minimum contrast. Body text keeps at least a 4.5:1 WCAG contrast ratio on the background and every panel.
- When the terminal switches between light and dark, Octocode queries the colors again and rebuilds the theme.

The theme adapts to what the terminal reports:

| Terminal reports           | Result                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Background and ANSI colors | Colors from the terminal palette, placed for the actual background.                                                                                    |
| Background only            | Octocode's own hues, placed for the actual background.                                                                                                 |
| Nothing                    | ANSI color indices and the terminal's default colors, which the terminal renders itself. Secondary text is faint, and panels have no background color. |

Octocode asks the terminal for its colors when it starts. Terminals usually answer within a few milliseconds, and Octocode waits at most 100 ms before showing the startup header. If the terminal does not answer in time, Octocode uses the ANSI color fallback, and it still applies the colors if they arrive later, for example over a slow SSH connection. `system` is a reserved name: a custom theme with that name is ignored.

## Colorblind-safe theme

`octocode-colorblind` is a dark theme built on the Okabe-Ito palette. Success and added lines are blue, errors and removed lines are orange, and warnings are yellow, so no state depends on telling red from green. Its text keeps the same 4.5:1 contrast as `octocode-dark`. Select it with `{ "theme": "octocode-colorblind" }`.

## Light colorblind and ANSI themes

`octocode-colorblind-light` is the light counterpart of `octocode-colorblind`: the same Okabe-Ito roles (blue success, orange errors, yellow warnings) darkened for white backgrounds, at the same 4.5:1 contrast.

`octocode-ansi` is a dark theme that uses only the terminal's 16 named colors, so it follows the terminal's own palette (error red is a fixed 256-color red to stay readable on dark backgrounds). Without a `theme` setting, or with the default `octocode-light/octocode-dark` pair, Octocode picks it on a terminal that names itself 16-color. Any other setting is honored as written.

## Terminals with 16 colors

On a terminal that names itself 16-color (`TERM=linux`, `ansi`, `vt100`, `xterm-color` or `*-16color`) and does not report truecolor, Octocode maps every theme color to the nearest of the 16 ANSI colors. Set `OCTOCODE_TRUE_COLOR=1` to force truecolor.

<a id="selecting-a-theme"></a>

## Choose a theme

Open `/settings`, choose **Interface and session** and select **Theme**. You can use one theme for every terminal appearance or choose separate themes for light and dark terminals.

The selection is saved as the `theme` setting:

```json
{
	"theme": "octocode-dark"
}
```

Without a `theme` setting, Octocode uses `octocode-light/octocode-dark`.

Automatic mode stores the light theme first and the dark theme second:

```json
{
	"theme": "octocode-light/octocode-dark"
}
```

Octocode decides whether the terminal is light or dark from its reported background and foreground colors. If the terminal does not report its background, Octocode uses the terminal's light/dark notification, then the `COLORFGBG` environment variable, then dark. The same decision picks the theme of a light/dark pair and the appearance of `system`. When automatic mode is active, Octocode changes themes when the terminal reports an appearance change. Theme names cannot contain `/` because Octocode reserves it for this setting format.

Use `--use-theme` to choose the initial theme for one invocation without changing the saved setting:

```bash
octocode --use-theme octocode-light
octocode --use-theme octocode-light/octocode-dark
```

## Create a custom theme

Create a new JSON file conforming to `schemas/theme.schema.json` in the installed package (or start from a built-in theme's values). The built-in themes share colors through variables. The Octocode palettes use RGB hexadecimal values; the legacy palettes use OKHSL values so you can adjust a hue, saturation, or lightness directly.

1. Save the file as `<agent-dir>/themes/my-theme.json`. The agent directory defaults to `~/.octocode/octocodecode/`; see [configuration](configuration.md#agent-directory).
2. Set its `name` to `my-theme`.
3. Change values in `vars` and `colors`.
4. Select `my-theme` through `/settings` (**Interface and session**).

Use the theme name as the filename. Octocode hot-reloads the active user theme only from `<agent-dir>/themes/<name>.json`. Run `/reload` after adding or changing a theme from any other source.

## Understand the theme file

| Property     | Required | Responsibility                                                                                                           |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------ |
| `$schema`    | No       | Enables editor validation and completion against Octocode's published schema.                                            |
| `name`       | Yes      | Identifies the theme in selectors and settings. It must be unique, cannot contain `/`, and cannot be `system`.           |
| `appearance` | No       | `"dark"` or `"light"`: the background the theme is designed for. Octocode detects it from the theme colors when omitted. |
| `vars`       | No       | Defines reusable color values. Variables can reference other variables.                                                  |
| `colors`     | Yes      | Assigns colors to terminal UI roles. The schema identifies required and optional roles.                                  |
| `export`     | No       | Overrides page and panel backgrounds in HTML exports.                                                                    |

Theme objects are strict: only documented top-level fields and color tokens are accepted. Define reusable custom colors under `vars`; custom keys under `colors` or `export` and additional top-level metadata are rejected.

A color can be written in six forms:

| Form               | Example                 | Meaning                                                                                                                                                                                     |
| ------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RGB hexadecimal    | `"#0af"` or `"#00aaff"` | A three- or six-digit sRGB color.                                                                                                                                                           |
| OKLCH              | `"oklch(62% 0.1 200)"`  | Perceptual lightness, chroma, and hue.                                                                                                                                                      |
| OKHSL              | `"okhsl(250 60% 55%)"`  | Hue, saturation, and lightness. Saturation is relative to the most the sRGB gamut allows at that hue and lightness, so every value is in gamut and equal saturation looks equally colorful. |
| 256-color index    | `39`                    | An ANSI palette index from `0` through `255`.                                                                                                                                               |
| Variable reference | `"primary"`             | The value of an entry in `vars`.                                                                                                                                                            |
| Terminal default   | `""`                    | The terminal's default foreground or background color.                                                                                                                                      |

Terminal default colors render as the terminal's own colors. Where Octocode needs a concrete value, such as HTML export, it uses the default colors the terminal reports, or a black or white guess based on the theme's appearance.

Octocode resolves chained variable references. A missing variable or circular reference makes the theme invalid. Octocode uses truecolor when available, gamut-maps OKLCH to sRGB, and approximates colors for 256-color terminals. HTML exports convert OKHSL values to hexadecimal because CSS does not support them. If colors differ from their source values, check your terminal's truecolor detection and contrast settings. See Configure Your Terminal.

`schemas/theme.schema.json` in the installed package lists the exact properties, required colors and accepted value types.

Octocode reports invalid theme files during startup and `/reload`.

## Find the color to change

Theme colors describe interface roles rather than individual components. Use these groups to find the relevant part of the schema:

| Area                     | Color names                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| General interface        | `accent`, `border*`, `text`, `muted`, `dim`, `success`, `error`, `warning`, `running`    |
| Selection and fullscreen | `selectedBg`, `searchMatch*`, `scrollbar*`                                               |
| Messages                 | `userMessage*`, `customMessage*`, `thinkingText`                                         |
| Tool execution           | `toolPendingBg`, `toolSuccessBg`, `toolErrorBg`, `toolTitle`, `toolOutput`, `toolReason` |
| Markdown                 | `md*`                                                                                    |
| Tool diffs               | `toolDiff*`                                                                              |
| Syntax highlighting      | `syntax*`                                                                                |
| Editor modes             | `thinking*`, `bashMode`                                                                  |
| HTML export              | `export.pageBg`, `export.cardBg`, `export.infoBg`                                        |

The schema is the format reference. The built-in themes provide complete values that you can copy and adjust.

These colors are optional and inherit another color when omitted:

| Optional color    | Fallback        |
| ----------------- | --------------- |
| `running`         | `accent`        |
| `scrollbarTrack`  | `muted`         |
| `scrollbarThumb`  | `text`          |
| `searchMatchBg`   | `selectedBg`    |
| `searchMatchText` | `text`          |
| `toolReason`      | `muted`         |
| `thinkingMax`     | `thinkingXhigh` |
| `brandStart`      | `accent`        |
| `brandMid`        | `borderAccent`  |
| `brandEnd`        | `mdLink`        |
| `brandGlow`       | `accent`        |

If `export` colors are omitted, Octocode derives HTML page and panel backgrounds from `userMessageBg`.

## Load a theme from a project or package

Place a project theme in `.octocode/themes/`. Project themes load only after project trust is granted.

You can also load theme files and directories through the `themes` setting or distribute them in an Octocode package. See [configuration](configuration.md#where-each-configuration-belongs), [settings](settings.md) and [packages](packages.md).

Each loaded theme must have a unique name. Octocode reports duplicate names as resource collisions.
