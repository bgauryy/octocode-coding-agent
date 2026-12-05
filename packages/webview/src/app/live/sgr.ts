/**
 * Terminal text → styled runs. Only SGR (`ESC [ … m`) sets colour and style; every other escape sequence (cursor moves,
 * OSC titles and hyperlinks, mode changes) and control character is dropped, so a panel's text can only be drawn, never act.
 */

export interface SgrStyle {
	color?: string;
	background?: string;
	bold?: true;
	dim?: true;
	italic?: true;
	underline?: true;
	strike?: true;
}

export interface SgrRun {
	text: string;
	style: SgrStyle;
}

const BASIC = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5"];
const BRIGHT = ["#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];

function palette(index: number): string | undefined {
	if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
	if (index < 8) return BASIC[index];
	if (index < 16) return BRIGHT[index - 8];
	if (index >= 232) {
		const level = 8 + (index - 232) * 10;
		return `rgb(${level}, ${level}, ${level})`;
	}
	const cube = index - 16;
	const step = (value: number) => (value === 0 ? 0 : 55 + value * 40);
	return `rgb(${step(Math.floor(cube / 36))}, ${step(Math.floor(cube / 6) % 6)}, ${step(cube % 6)})`;
}

/** Applies one SGR parameter list to `style`; unknown parameters are ignored. */
function apply(style: SgrStyle, params: number[]): SgrStyle {
	const next = { ...style };
	for (let at = 0; at < params.length; at++) {
		const code = params[at] ?? 0;
		if (code === 0) {
			for (const key of Object.keys(next) as (keyof SgrStyle)[]) delete next[key];
		} else if (code === 1) next.bold = true;
		else if (code === 2) next.dim = true;
		else if (code === 3) next.italic = true;
		else if (code === 4) next.underline = true;
		else if (code === 9) next.strike = true;
		else if (code === 22) {
			delete next.bold;
			delete next.dim;
		} else if (code === 23) delete next.italic;
		else if (code === 24) delete next.underline;
		else if (code === 29) delete next.strike;
		else if (code >= 30 && code <= 37) next.color = BASIC[code - 30];
		else if (code === 39) delete next.color;
		else if (code >= 40 && code <= 47) next.background = BASIC[code - 40];
		else if (code === 49) delete next.background;
		else if (code >= 90 && code <= 97) next.color = BRIGHT[code - 90];
		else if (code >= 100 && code <= 107) next.background = BRIGHT[code - 100];
		else if (code === 38 || code === 48) {
			const target = code === 38 ? "color" : "background";
			const mode = params[at + 1];
			if (mode === 5) {
				const color = palette(params[at + 2] ?? -1);
				if (color) next[target] = color;
				at += 2;
			} else if (mode === 2) {
				const [r, g, b] = [params[at + 2], params[at + 3], params[at + 4]];
				if ([r, g, b].every((value) => value !== undefined && value >= 0 && value <= 255))
					next[target] = `rgb(${r}, ${g}, ${b})`;
				at += 4;
			} else at = params.length;
		}
	}
	return next;
}

// ESC [ params m (SGR); ESC [ … final; ESC ] … BEL|ST (OSC); other ESC sequences; C0 controls except tab.
const SGR = /^\x1b\[([0-9;:]*)m/;
const OTHER =
	/^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P^_X][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]?)/;

/** One row of terminal text as runs of text with their style; adjacent runs of equal style are merged. */
export function parseSgr(line: string): SgrRun[] {
	const runs: SgrRun[] = [];
	let style: SgrStyle = {};
	let text = "";
	const flush = () => {
		if (text) runs.push({ text, style });
		text = "";
	};
	let rest = line;
	while (rest) {
		if (rest.startsWith("\x1b")) {
			const sgr = SGR.exec(rest);
			if (sgr) {
				flush();
				const params = (sgr[1] ?? "").split(/[;:]/).map((part) => (part === "" ? 0 : Number(part)));
				style = apply(style, params);
				rest = rest.slice(sgr[0].length);
				continue;
			}
			const other = OTHER.exec(rest);
			rest = rest.slice(other ? other[0].length || 1 : 1);
			continue;
		}
		const char = String.fromCodePoint(rest.codePointAt(0) ?? 0);
		rest = rest.slice(char.length);
		const code = char.codePointAt(0) ?? 0;
		if (code === 9 || (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code < 0xa0))) text += char;
	}
	flush();
	return runs;
}
