/** Host-free terminal color, gradient, shimmer, design-token and animation-clock helpers. */

import { Clock, type ClockSubscriber, type ClockSubscription } from "./clock.ts";
import { isColorForced } from "./force-color.ts";
import { graphemeSegments, graphemeWidth, visibleWidth } from "./terminal-width.ts";
import type { RgbColor, TerminalColorMode } from "./terminal-types.ts";

export type { RgbColor, TerminalColorMode };

// ---- oklab.ts
/**
 * Oklab and OKHSL <-> sRGB conversion. `colors.ts` builds its OKLCH, OKHSL, and color mixing on it.
 *
 * Oklab and OKHSL are Björn Ottosson's color spaces; OKHSL's saturation is relative to the sRGB gamut at
 * each hue and lightness. This is a port of his reference implementation (https://bottosson.github.io/posts/colorpicker/),
 * Copyright (c) 2021 Björn Ottosson, used under the MIT license:
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
 * following conditions: The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
 * KIND, EXPRESS OR IMPLIED.
 */

type Vector = [number, number, number];
type Matrix = [Vector, Vector, Vector];

const multiply = (m: Matrix, [x, y, z]: Vector): Vector =>
	m.map((row) => row[0] * x + row[1] * y + row[2] * z) as Vector;

// OKHSL <-> sRGB

const LINEAR_SRGB_TO_LMS: Matrix = [
	[0.4122214694707629, 0.5363325372617349, 0.0514459932675022],
	[0.2119034958178251, 0.6806995506452344, 0.1073969535369405],
	[0.0883024591900564, 0.2817188391361215, 0.6299787016738222],
];
const LMS_TO_LAB: Matrix = [
	[0.210454268309314, 0.793617774702305, -0.0040720430116193],
	[1.9779985324311684, -2.42859224204858, 0.450593709617411],
	[0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const LAB_TO_LMS: Matrix = [
	[1, 0.3963377773761749, 0.2158037573099136],
	[1, -0.1055613458156586, -0.0638541728258133],
	[1, -0.0894841775298119, -1.2914855480194092],
];
const LMS_TO_LINEAR_SRGB: Matrix = [
	[4.0767416360759583, -3.3077115392580629, 0.2309699031821043],
	[-1.2684379732850315, 2.6097573492876882, -0.341319376002657],
	[-0.0041960761386756, -0.7034186179359362, 1.7076146940746117],
];
/**
 * Per sRGB channel (red, green, blue): the (a, b) half-plane where that channel clips
 * first, and the polynomial approximating the maximum saturation there.
 */
const SATURATION_FIT: [[number, number], number[]][] = [
	[
		[-1.8817031, -0.80936501],
		[1.19086277, 1.76576728, 0.59662641, 0.75515197, 0.56771245],
	],
	[
		[1.8144408, -1.19445267],
		[0.73956515, -0.45954404, 0.08285427, 0.12541073, -0.14503204],
	],
	[
		[0.13110758, 1.81333971],
		[1.35733652, -0.00915799, -1.1513021, -0.50559606, 0.00692167],
	],
];
const K1 = 0.206;
const K2 = 0.03;
const K3 = (1 + K1) / (1 + K2);

/** Oklab lightness to OKHSL lightness. */
export const oklabToOkhslLightness = (x: number): number =>
	0.5 * (K3 * x - K1 + Math.sqrt((K3 * x - K1) ** 2 + 4 * K2 * K3 * x));
/** OKHSL lightness to Oklab lightness. */
const okhslToOklabLightness = (x: number): number => (x * x + K1 * x) / (K3 * (x + K2));

/** sRGB transfer function: linear to encoded channel, both 0-1. */
const linearToSrgb = (value: number): number =>
	value > 0.0031308 ? 1.055 * value ** (1 / 2.4) - 0.055 : 12.92 * value;
/** Inverse sRGB transfer function: encoded to linear channel, both 0-1. */
const srgbToLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);

/** Oklab [L, a, b] to linear sRGB [r, g, b] (0-1, may leave the gamut). */
export function oklabToLinearSrgb(lab: Vector): Vector {
	return multiply(LMS_TO_LINEAR_SRGB, multiply(LAB_TO_LMS, lab).map((value) => value ** 3) as Vector);
}

/** Linear sRGB [r, g, b] (0-1) to Oklab [L, a, b]. */
function linearSrgbToOklab(rgb: Vector): Vector {
	return multiply(LMS_TO_LAB, multiply(LINEAR_SRGB_TO_LMS, rgb).map(Math.cbrt) as Vector);
}

/** sRGB channels (0-255) to Oklab [L, a, b]. */
export function rgbToOklab({ r, g, b }: RgbColor): Vector {
	return linearSrgbToOklab([r / 255, g / 255, b / 255].map(srgbToLinear) as Vector);
}

/** OKLab lightness of an sRGB color, 0-1. */
export const rgbToOklabLightness = (rgb: RgbColor): number => rgbToOklab(rgb)[0];

/** Linear sRGB [r, g, b] to sRGB channels (0-255, rounded), clipping out-of-gamut channels. */
export function linearSrgbToRgb(linear: Vector): RgbColor {
	const [r, g, b] = linear.map((value) => Math.round(Math.min(1, Math.max(0, linearToSrgb(value))) * 255));
	return { r, g, b };
}

/** Rate of change of each cube-root LMS component along a chroma direction (a, b). */
function lmsSlopes(a: number, b: number): Vector {
	return [LAB_TO_LMS[0], LAB_TO_LMS[1], LAB_TO_LMS[2]].map((row) => row[1] * a + row[2] * b) as Vector;
}

/** Largest saturation (C/L) inside sRGB for hue (a, b): polynomial fit plus one Halley step. */
function maxSaturation(a: number, b: number): number {
	const channel = SATURATION_FIT.findIndex(([[x, y]], index) => index === 2 || x * a + y * b > 1);
	const [k0, k1, k2, k3, k4] = SATURATION_FIT[channel][1];
	const weights = LMS_TO_LINEAR_SRGB[channel];
	const saturation = k0 + k1 * a + k2 * b + k3 * a * a + k4 * a * b;

	const slopes = lmsSlopes(a, b);
	const base = slopes.map((k) => 1 + saturation * k);
	const dot = (values: number[]) => values.reduce((sum, value, index) => sum + weights[index] * value, 0);
	const f = dot(base.map((value) => value ** 3));
	const f1 = dot(base.map((value, index) => 3 * slopes[index] * value ** 2));
	const f2 = dot(base.map((value, index) => 6 * slopes[index] ** 2 * value));
	return saturation - (f * f1) / (f1 * f1 - 0.5 * f * f2);
}

/** Oklab lightness and chroma of the most saturated sRGB color of hue (a, b). */
function cusp(a: number, b: number): [number, number] {
	const saturation = maxSaturation(a, b);
	const lightness = Math.cbrt(1 / Math.max(...oklabToLinearSrgb([1, saturation * a, saturation * b])));
	return [lightness, lightness * saturation];
}

/** Chroma where the constant-lightness line at `lightness` leaves the sRGB gamut. */
function maxChroma(a: number, b: number, lightness: number, [cuspL, cuspC]: [number, number]): number {
	if (lightness <= cuspL) return (cuspC * lightness) / cuspL;
	// Upper half: triangle edge, then one Halley step against each channel reaching 1.
	const t = (cuspC * (lightness - 1)) / (cuspL - 1);
	const slopes = lmsSlopes(a, b);
	const lms = slopes.map((k) => lightness + t * k);
	const cubes = lms.map((value) => value ** 3);
	const first = lms.map((value, index) => 3 * slopes[index] * value ** 2);
	const second = lms.map((value, index) => 6 * slopes[index] ** 2 * value);
	const dot = (row: Vector, values: number[]) => row[0] * values[0] + row[1] * values[1] + row[2] * values[2];
	const steps = LMS_TO_LINEAR_SRGB.map((row) => {
		const f = dot(row, cubes) - 1;
		const f1 = dot(row, first);
		const f2 = dot(row, second);
		const u = f1 / (f1 * f1 - 0.5 * f * f2);
		return u >= 0 ? -f * u : Number.MAX_VALUE;
	});
	return t + Math.min(...steps);
}

/** OKHSL's chroma reference points at lightness L and hue (a, b): [c0, cMid, cMax]. */
function chromaStops(L: number, a: number, b: number): [number, number, number] {
	const peak = cusp(a, b);
	const cMax = maxChroma(a, b, L, peak);
	const k = cMax / Math.min(L * (peak[1] / peak[0]), (1 - L) * (peak[1] / (1 - peak[0])));
	const midS =
		0.11516993 +
		1 /
			(7.4477897 +
				4.1590124 * b +
				a *
					(-2.19557347 +
						1.75198401 * b +
						a * (-2.13704948 - 10.02301043 * b + a * (-4.24894561 + 5.38770819 * b + 4.69891013 * a))));
	const midT =
		0.11239642 +
		1 /
			(1.6132032 -
				0.68124379 * b +
				a *
					(0.40370612 +
						0.90148123 * b +
						a * (-0.27087943 + 0.6122399 * b + a * (0.00299215 - 0.45399568 * b - 0.14661872 * a))));
	const cMid = 0.9 * k * Math.sqrt(Math.sqrt(1 / (1 / (L * midS) ** 4 + 1 / ((1 - L) * midT) ** 4)));
	const c0 = Math.sqrt(1 / (1 / (L * 0.4) ** 2 + 1 / ((1 - L) * 0.8) ** 2));
	return [c0, cMid, cMax];
}

/**
 * Convert OKHSL to sRGB channels (0-255, rounded), clipping out-of-gamut channels.
 * @param hue Hue in degrees.
 * @param saturation Saturation, 0-1.
 * @param lightness Lightness, 0-1.
 */
export function okhslToRgb(hue: number, saturation: number, lightness: number): RgbColor {
	const L = okhslToOklabLightness(lightness);
	let lab: Vector = [L, 0, 0];
	if (L > 0 && L < 1 && saturation > 0) {
		const angle = (2 * Math.PI * (((hue % 360) + 360) % 360)) / 360;
		const a = Math.cos(angle);
		const b = Math.sin(angle);
		const [c0, cMid, cMax] = chromaStops(L, a, b);
		// Chroma rises from 0 through cMid at s = 0.8 to cMax at s = 1.
		let chroma: number;
		if (saturation < 0.8) {
			const t = 1.25 * saturation;
			const k1 = 0.8 * c0;
			chroma = (t * k1) / (1 - (1 - k1 / cMid) * t);
		} else {
			const t = 5 * (saturation - 0.8);
			const k1 = (0.2 * cMid ** 2 * 1.25 ** 2) / c0;
			chroma = cMid + (t * k1) / (1 - (1 - k1 / (cMax - cMid)) * t);
		}
		lab = [L, chroma * a, chroma * b];
	}
	return linearSrgbToRgb(oklabToLinearSrgb(lab));
}

/**
 * Convert sRGB channels (0-255) to OKHSL.
 * @returns Hue `h` in degrees (0 for grays), saturation `s` and lightness `l` 0-1.
 */
export function rgbToOkhsl(rgb: RgbColor): { h: number; s: number; l: number } {
	const [L, labA, labB] = rgbToOklab(rgb);
	const chroma = Math.hypot(labA, labB);
	const lightness = oklabToOkhslLightness(L);
	if (chroma < 1e-9 || lightness <= 0 || lightness >= 1) return { h: 0, s: 0, l: lightness };

	const hue = ((Math.atan2(labB, labA) * 180) / Math.PI + 360) % 360;
	const [c0, cMid, cMax] = chromaStops(L, labA / chroma, labB / chroma);
	let saturation: number;
	if (chroma < cMid) {
		const k1 = 0.8 * c0;
		saturation = 0.8 * (chroma / (k1 + (1 - k1 / cMid) * chroma));
	} else {
		const k1 = (0.2 * cMid ** 2 * 1.25 ** 2) / c0;
		const offset = chroma - cMid;
		saturation = 0.8 + 0.2 * (offset / (k1 + (1 - k1 / (cMax - cMid)) * offset));
	}
	return { h: hue, s: Math.min(1, Math.max(0, saturation)), l: lightness };
}

// ---- ansi16.ts

/**
 * The 16 ANSI colors as most terminals draw them (xterm defaults): the target of the 16-color tier, and the RGB of
 * indexed colors 0-15 everywhere else (`colors.ts`), so both read one palette.
 */
export const ANSI16_RGB: readonly RgbColor[] = [
	[0, 0, 0],
	[205, 0, 0],
	[0, 205, 0],
	[205, 205, 0],
	[0, 0, 238],
	[205, 0, 205],
	[0, 205, 205],
	[229, 229, 229],
	[127, 127, 127],
	[255, 0, 0],
	[0, 255, 0],
	[255, 255, 0],
	[92, 92, 255],
	[255, 0, 255],
	[0, 255, 255],
	[255, 255, 255],
].map(([r, g, b]) => ({ r, g, b }));

const CHROMATIC = [1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14] as const;
const GRAYS = [0, 7, 8, 15] as const;
const ANSI16_LAB = ANSI16_RGB.map((rgb) => rgbToOklab(rgb));
const ANSI16_HUE = ANSI16_LAB.map(([, a, b]) => Math.atan2(b, a));
/** Below this OKLab chroma a color reads as gray: it maps to the nearest gray by lightness. */
const GRAY_CHROMA = 0.04;
/**
 * A hue gap of 30° costs as much as a lightness gap of 0.5: terminals vary the lightness of their 16 colors more than
 * their hue, and a status color must keep its hue (a pastel red stays red, never the gray a plain RGB distance picks).
 */
const HUE_STEP = Math.PI / 6;
const LIGHTNESS_STEP = 0.5;

function nearest(indexes: readonly number[], cost: (index: number) => number): number {
	let best = indexes[0];
	let bestCost = cost(best);
	for (const index of indexes) {
		const next = cost(index);
		if (next < bestCost) {
			best = index;
			bestCost = next;
		}
	}
	return best;
}

/** The index (0-15) of the ANSI color closest to `color`: grays by lightness, other colors by hue first. */
export function rgbToAnsi16(color: RgbColor): number {
	const [l, a, b] = rgbToOklab(color);
	if (Math.hypot(a, b) < GRAY_CHROMA) return nearest(GRAYS, (index) => Math.abs(ANSI16_LAB[index][0] - l));
	const hue = Math.atan2(b, a);
	return nearest(CHROMATIC, (index) => {
		const gap = Math.abs(hue - ANSI16_HUE[index]);
		const turn = Math.min(gap, 2 * Math.PI - gap) / HUE_STEP;
		return turn * turn + ((l - ANSI16_LAB[index][0]) / LIGHTNESS_STEP) ** 2;
	});
}

/** SGR parameter of ANSI color `index` (0-15): 30-37 and 90-97 for text, 40-47 and 100-107 for backgrounds. */
export function ansi16Code(index: number, background: boolean): number {
	return (index < 8 ? (background ? 40 : 30) : background ? 100 : 90) + (index % 8);
}

// ---- colors.ts

export interface IndexedColor {
	readonly kind: "indexed";
	readonly index: number;
}

export interface RgbColorValue {
	readonly kind: "rgb";
	readonly r: number;
	readonly g: number;
	readonly b: number;
}

export interface OklchColorValue {
	readonly kind: "oklch";
	readonly l: number;
	readonly c: number;
	readonly h: number;
}

/** A concrete color. Every color can be converted to sRGB, so color math never fails. */
export type Color = IndexedColor | RgbColorValue | OklchColorValue;
/**
 * How much color the terminal gets: `"none"` writes no color sequence at all (NO_COLOR, `TERM=dumb`), while text
 * attributes (bold, dim, underline, inverse) still apply.
 */
export type ColorMixSpace = "oklch" | "srgb";

export interface OklchChannels {
	l: number;
	c: number;
	h: number;
}

/**
 * OKHSL channels: hue in degrees, saturation and lightness 0-1. Saturation is relative to the most the
 * sRGB gamut allows at that hue and lightness, so every value is in gamut.
 */
export interface OkhslChannels {
	h: number;
	s: number;
	l: number;
}

export interface TextAttributes {
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	underline?: boolean;
	inverse?: boolean;
	strikethrough?: boolean;
}

export interface TextStyle extends TextAttributes {
	fg?: Color;
	bg?: Color;
}

function requireFinite(value: number, name: string): void {
	if (!Number.isFinite(value)) throw new Error(`${name} must be finite`);
}

export function indexedColor(index: number): IndexedColor {
	if (!Number.isInteger(index) || index < 0 || index > 255) {
		throw new Error(`ANSI color index must be an integer from 0 to 255: ${index}`);
	}
	return Object.freeze({ kind: "indexed", index });
}

export function rgbColor(r: number, g: number, b: number): RgbColorValue {
	for (const [name, value] of [
		["r", r],
		["g", g],
		["b", b],
	] as const) {
		requireFinite(value, name);
		if (value < 0 || value > 255) throw new Error(`${name} must be between 0 and 255: ${value}`);
	}
	return Object.freeze({ kind: "rgb", r, g, b });
}

export function oklchColor(l: number, c: number, h: number): OklchColorValue {
	requireFinite(l, "l");
	requireFinite(c, "c");
	requireFinite(h, "h");
	if (l < 0 || l > 1) throw new Error(`l must be between 0 and 1: ${l}`);
	if (c < 0) throw new Error(`c must not be negative: ${c}`);
	return Object.freeze({ kind: "oklch", l, c, h: ((h % 360) + 360) % 360 });
}

const NUMBER_PATTERN = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?`;
const OKLCH_PATTERN = new RegExp(
	`^oklch\\(\\s*(${NUMBER_PATTERN})(%)?\\s+(${NUMBER_PATTERN})\\s+(${NUMBER_PATTERN})(?:deg)?\\s*\\)$`,
	"i",
);
const OKHSL_PATTERN = new RegExp(
	`^okhsl\\(\\s*(${NUMBER_PATTERN})(?:deg)?\\s+(${NUMBER_PATTERN})(%)?\\s+(${NUMBER_PATTERN})(%)?\\s*\\)$`,
	"i",
);

/**
 * An OKHSL color, converted to sRGB. Saturation is relative to the sRGB gamut at the hue and lightness,
 * so equal saturation looks equally colorful across hues and lightness.
 * @param h Hue in degrees.
 * @param s Saturation, 0-1.
 * @param l Lightness, 0-1.
 */
export function okhslColor(h: number, s: number, l: number): RgbColorValue {
	requireFinite(h, "h");
	requireFinite(s, "s");
	requireFinite(l, "l");
	if (s < 0 || s > 1) throw new Error(`s must be between 0 and 1: ${s}`);
	if (l < 0 || l > 1) throw new Error(`l must be between 0 and 1: ${l}`);
	const { r, g, b } = okhslToRgb(h, s, l);
	return rgbColor(r, g, b);
}

export function colorToOkhsl(color: Color): OkhslChannels {
	return rgbToOkhsl(colorToRgb(color));
}

export function parseColor(value: string | number): Color {
	if (typeof value === "number") return indexedColor(value);

	const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value);
	if (hex) {
		const digits = hex[1].length === 3 ? hex[1].replace(/./g, (digit) => digit + digit) : hex[1];
		return rgbColor(
			Number.parseInt(digits.slice(0, 2), 16),
			Number.parseInt(digits.slice(2, 4), 16),
			Number.parseInt(digits.slice(4, 6), 16),
		);
	}

	const oklch = OKLCH_PATTERN.exec(value);
	if (oklch) {
		const lightness = Number.parseFloat(oklch[1]) / (oklch[2] ? 100 : 1);
		return oklchColor(lightness, Number.parseFloat(oklch[3]), Number.parseFloat(oklch[4]));
	}

	const okhsl = OKHSL_PATTERN.exec(value);
	if (okhsl) {
		const saturation = Number.parseFloat(okhsl[2]) / (okhsl[3] ? 100 : 1);
		const lightness = Number.parseFloat(okhsl[4]) / (okhsl[5] ? 100 : 1);
		return okhslColor(Number.parseFloat(okhsl[1]), saturation, lightness);
	}

	throw new Error(`Invalid color value: ${value}`);
}

const CUBE_VALUES = [0, 95, 135, 175, 215, 255] as const;
const GRAY_VALUES = Array.from({ length: 24 }, (_, index) => 8 + index * 10);

function indexedToRgb(index: number): RgbColor {
	if (index < 16) return { ...ANSI16_RGB[index] };
	if (index < 232) {
		const cubeIndex = index - 16;
		return {
			r: CUBE_VALUES[Math.floor(cubeIndex / 36)],
			g: CUBE_VALUES[Math.floor((cubeIndex % 36) / 6)],
			b: CUBE_VALUES[cubeIndex % 6],
		};
	}
	const gray = 8 + (index - 232) * 10;
	return { r: gray, g: gray, b: gray };
}

function isInSrgbGamut(linear: number[]): boolean {
	const epsilon = 1e-7;
	return linear.every((channel) => channel >= -epsilon && channel <= 1 + epsilon);
}

function oklchToRgb({ l, c, h }: OklchChannels): RgbColor {
	// Gamut mapping keeps the hue fixed, so its direction is computed once and scaled by chroma.
	const radians = (h * Math.PI) / 180;
	const cos = Math.cos(radians);
	const sin = Math.sin(radians);
	const atChroma = (chroma: number) => oklabToLinearSrgb([l, chroma * cos, chroma * sin]);

	const direct = atChroma(c);
	if (isInSrgbGamut(direct)) return linearSrgbToRgb(direct);

	// Reduce chroma until the color fits. The achromatic color is always in gamut, so it is the
	// fallback when no bisection step fits, e.g. `oklch(100% 0.3 150)` must map to white.
	let linear = atChroma(0);
	let low = 0;
	let high = c;
	for (let index = 0; index < 20; index++) {
		const chroma = (low + high) / 2;
		const candidate = atChroma(chroma);
		if (isInSrgbGamut(candidate)) {
			low = chroma;
			linear = candidate;
		} else {
			high = chroma;
		}
	}
	return linearSrgbToRgb(linear);
}

export function colorToRgb(color: Color): RgbColor {
	switch (color.kind) {
		case "indexed":
			return indexedToRgb(color.index);
		case "rgb":
			return { r: color.r, g: color.g, b: color.b };
		case "oklch":
			return oklchToRgb(color);
	}
}

export function colorToOklch(color: Color): OklchChannels {
	if (color.kind === "oklch") return { l: color.l, c: color.c, h: color.h };
	const [l, a, b] = rgbToOklab(colorToRgb(color));
	return { l, c: Math.hypot(a, b), h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 };
}

export function colorToHex(color: Color): string {
	const { r, g, b } = colorToRgb(color);
	const channel = (value: number) => Math.round(value).toString(16).padStart(2, "0");
	return `#${channel(r)}${channel(g)}${channel(b)}`;
}

export function mixColors(first: Color, second: Color, amount: number, space: ColorMixSpace = "oklch"): Color {
	requireFinite(amount, "amount");
	if (amount < 0 || amount > 1) throw new Error(`amount must be between 0 and 1: ${amount}`);

	if (space === "srgb") {
		const a = colorToRgb(first);
		const b = colorToRgb(second);
		return rgbColor(a.r + (b.r - a.r) * amount, a.g + (b.g - a.g) * amount, a.b + (b.b - a.b) * amount);
	}

	const a = colorToOklch(first);
	const b = colorToOklch(second);
	const firstHue = a.c < 1e-7 ? b.h : a.h;
	const secondHue = b.c < 1e-7 ? firstHue : b.h;
	const hueDelta = ((secondHue - firstHue + 540) % 360) - 180;
	return oklchColor(a.l + (b.l - a.l) * amount, a.c + (b.c - a.c) * amount, firstHue + hueDelta * amount);
}

function findClosest(values: readonly number[], target: number): number {
	let closestIndex = 0;
	let closestDistance = Infinity;
	for (let index = 0; index < values.length; index++) {
		const distance = Math.abs(target - values[index]);
		if (distance < closestDistance) {
			closestIndex = index;
			closestDistance = distance;
		}
	}
	return closestIndex;
}

function colorDistance(first: RgbColor, second: RgbColor): number {
	const dr = first.r - second.r;
	const dg = first.g - second.g;
	const db = first.b - second.b;
	return dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
}

function rgbToAnsi256(color: RgbColor): number {
	const rIndex = findClosest(CUBE_VALUES, color.r);
	const gIndex = findClosest(CUBE_VALUES, color.g);
	const bIndex = findClosest(CUBE_VALUES, color.b);
	const cubeColor = { r: CUBE_VALUES[rIndex], g: CUBE_VALUES[gIndex], b: CUBE_VALUES[bIndex] };
	const cubeIndex = 16 + 36 * rIndex + 6 * gIndex + bIndex;

	const gray = Math.round(0.299 * color.r + 0.587 * color.g + 0.114 * color.b);
	const grayOffset = findClosest(GRAY_VALUES, gray);
	const grayValue = GRAY_VALUES[grayOffset];
	const spread = Math.max(color.r, color.g, color.b) - Math.min(color.r, color.g, color.b);
	if (
		spread < 10 &&
		colorDistance(color, { r: grayValue, g: grayValue, b: grayValue }) < colorDistance(color, cubeColor)
	) {
		return 232 + grayOffset;
	}
	return cubeIndex;
}

export { isColorForced };

/**
 * Whether the environment asks for no ANSI color: a non-empty `NO_COLOR` (https://no-color.org) or `OCTOCODE_NO_COLOR`
 * (`--no-color` sets it), or `TERM=dumb`, unless `FORCE_COLOR` forces color on (`--color` sets it).
 * Bold, dim, underline and inverse stay allowed, and motion is a separate choice.
 */
export function isColorDisabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	if (isColorForced(env)) return false;
	return Boolean(env.NO_COLOR) || Boolean(env.OCTOCODE_NO_COLOR) || env.TERM?.toLowerCase() === "dumb";
}

function colorAnsi(color: Color, mode: TerminalColorMode, background: boolean): string {
	if (mode === "none") return "";
	if (mode === "16color") {
		const index = color.kind === "indexed" && color.index < 16 ? color.index : rgbToAnsi16(colorToRgb(color));
		return `\x1b[${ansi16Code(index, background)}m`;
	}
	if (color.kind === "indexed") return `\x1b[${background ? 48 : 38};5;${color.index}m`;

	const rgb = colorToRgb(color);
	if (mode === "truecolor") {
		return `\x1b[${background ? 48 : 38};2;${Math.round(rgb.r)};${Math.round(rgb.g)};${Math.round(rgb.b)}m`;
	}
	return `\x1b[${background ? 48 : 38};5;${rgbToAnsi256(rgb)}m`;
}

export function foregroundAnsi(color: Color, mode: TerminalColorMode): string {
	return colorAnsi(color, mode, false);
}

export function backgroundAnsi(color: Color, mode: TerminalColorMode): string {
	return colorAnsi(color, mode, true);
}

export function styleText(text: string, options: TextStyle, mode: TerminalColorMode): string {
	return styleTextWithAnsi(
		text,
		options.fg && foregroundAnsi(options.fg, mode),
		options.bg && backgroundAnsi(options.bg, mode),
		options,
	);
}

/**
 * Like `styleText()`, but with precomputed color escape sequences, e.g. cached theme colors.
 * Colors in `options` are ignored.
 */
export function styleTextWithAnsi(
	text: string,
	fgAnsi: string | undefined,
	bgAnsi: string | undefined,
	options: TextAttributes,
): string {
	// Resets are prepended so they close in reverse order of the opening sequences.
	let prefix = "";
	let suffix = "";
	if (fgAnsi) {
		prefix += fgAnsi;
		suffix = "\x1b[39m";
	}
	if (bgAnsi) {
		prefix += bgAnsi;
		suffix = `\x1b[49m${suffix}`;
	}
	if (options.bold) prefix += "\x1b[1m";
	if (options.dim) prefix += "\x1b[2m";
	if (options.bold || options.dim) suffix = `\x1b[22m${suffix}`;
	if (options.italic) {
		prefix += "\x1b[3m";
		suffix = `\x1b[23m${suffix}`;
	}
	if (options.underline) {
		prefix += "\x1b[4m";
		suffix = `\x1b[24m${suffix}`;
	}
	if (options.inverse) {
		prefix += "\x1b[7m";
		suffix = `\x1b[27m${suffix}`;
	}
	if (options.strikethrough) {
		prefix += "\x1b[9m";
		suffix = `\x1b[29m${suffix}`;
	}
	return `${prefix}${text}${suffix}`;
}

// ---- gradient.ts

export interface GradientOptions {
	/** Color at the start (`linear`) or at both ends (`center`). */
	from: Color;
	/** Color at the end (`linear`) or in the middle (`center`). */
	to: Color;
	mode: TerminalColorMode;
	/** Paint the text (default) or the cells behind it. */
	layer?: "foreground" | "background";
	/** `linear` (default): `from` to `to` left to right. `center`: `from` at both ends, `to` in the middle. */
	shape?: "linear" | "center";
}

/** Color steps a gradient is quantized to: neighbouring cells of one step share one escape sequence. */
const STEPS = 8;

/**
 * Whether two colors can blend in `mode`: truecolor or 256 colors, and neither a palette index. A palette color
 * follows the terminal's own palette, which a fixed mix would override, and 16 colors cannot show a blend at all.
 */
export function canBlendColors(from: Color, to: Color, mode: TerminalColorMode): boolean {
	return (mode === "truecolor" || mode === "256color") && from.kind !== "indexed" && to.kind !== "indexed";
}

/**
 * A painter for a static gradient across a run of plain text, or undefined when the colors cannot blend in `mode`
 * (see `canBlendColors`), so the caller keeps its flat style. The color steps are computed once here; painting is
 * one table lookup per cell. Text that already carries escape sequences gets the `from` color flat, since its own
 * codes would cut the ramp.
 */
export function createGradient(options: GradientOptions): ((text: string) => string) | undefined {
	const { from, to, mode } = options;
	if (!canBlendColors(from, to, mode)) return undefined;
	const paint = options.layer === "background" ? backgroundAnsi : foregroundAnsi;
	const close = options.layer === "background" ? "\x1b[49m" : "\x1b[39m";
	const codes = Array.from({ length: STEPS + 1 }, (_, step) =>
		paint(step === 0 ? from : step === STEPS ? to : mixColors(from, to, step / STEPS), mode),
	);
	const center = options.shape === "center";
	return (text) => {
		if (text.length === 0) return text;
		if (text.includes("\x1b")) return `${codes[0]}${text}${close}`;
		const last = Math.max(1, visibleWidth(text) - 1);
		let out = "";
		let current: string | undefined;
		let cell = 0;
		for (const char of graphemeSegments(text)) {
			const x = Math.min(1, cell / last);
			const code = codes[Math.round((center ? 1 - Math.abs(2 * x - 1) : x) * STEPS)];
			if (code !== current) {
				out += code;
				current = code;
			}
			out += char;
			cell += graphemeWidth(char);
		}
		return `${out}${close}`;
	};
}

// ---- charset.ts
/**
 * Whether the terminal's locale cannot show the design marks. The locale is the first non-empty of LC_ALL, LC_CTYPE
 * and LANG; it is ASCII-only when it names no UTF-8 charset (`C`, `POSIX`, `en_US.ISO-8859-1`). With no locale set the
 * glyphs stay: containers and SSH sessions often set none while their terminal draws UTF-8.
 */
export function isAsciiLocale(env: Readonly<Record<string, string | undefined>>, _platform: string): boolean {
	const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find((value) => value !== undefined && value !== "");
	if (locale === undefined) return false;
	return !/utf-?8/i.test(locale);
}

// ---- design.ts
/**
 * The terminal design language shared by every surface: one mark per state, one spinner, one ellipsis, one set of
 * motion timings. Pure data: colours stay in the host's theme, which maps each state to a colour role.
 */

/** Read once at startup: a locale without UTF-8 gets ASCII stand-ins, one per mark, so every state keeps its own. */
const ascii = isAsciiLocale(process.env, process.platform);

/** The six states a tool, agent, question or run can be in. */
export type UiState = "pending" | "running" | "waiting" | "done" | "failed" | "stopped";

/**
 * Spinner frame sets. One thing on screen spins, the loader (`Loader`, drawn through `spinnerFrame`); every other
 * running mark is the still `GLYPH.running`, never a spinner frame held still.
 */
export const SPINNER = {
	braille: ascii ? ["|", "/", "-", "\\"] : ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
} as const satisfies Record<string, readonly string[]>;

/**
 * Marks. A state has exactly one glyph (an outcome inside a row: `✓ answered`, `✗ file: error`); the row's own state
 * is its state light (`LIGHT_GLYPH`). Presence and structure marks never stand for a state.
 */
const UNICODE_GLYPH = {
	pending: "○",
	running: "⏺",
	waiting: "◇",
	done: "✓",
	failed: "✗",
	stopped: "◼",
	/** Presence: a live session or connected server, never a state. */
	live: "●",
	message: "✉",
	warning: "⚠",
	turn: "✻",
	collapsed: "▸",
	expanded: "▾",
	cursor: "›",
	gutter: "⎿",
	reason: "↳",
	/** Leads a line of notes under a card: what the system adds about an action. Not a fold marker. */
	note: "▸",
	/** From one value to another (`A → B`), a state change or a question's answer. */
	arrow: "→",
	userBar: "▎",
} as const;

const ASCII_GLYPH: Readonly<Record<keyof typeof UNICODE_GLYPH, string>> = {
	pending: "o",
	running: "*",
	waiting: "?",
	done: "+",
	failed: "x",
	stopped: "#",
	live: "@",
	message: "=",
	warning: "!",
	turn: "~",
	collapsed: ">",
	expanded: "v",
	cursor: ">",
	gutter: "|",
	reason: "L",
	note: ">",
	arrow: "->",
	userBar: "|",
};

export const GLYPH: Readonly<Record<keyof typeof UNICODE_GLYPH, string>> = ascii ? ASCII_GLYPH : UNICODE_GLYPH;

/**
 * The state light: the one-cell circle in front of a tool, agent or work row and in the footer. It never moves, and
 * each state has its own shape, so it reads without colour: empty while idle or queued, full while running, half while
 * it waits for the user, a ringed dot when done, crossed when failed, barred when stopped.
 */
const UNICODE_LIGHT = {
	pending: "○",
	running: UNICODE_GLYPH.running,
	waiting: "◐",
	done: "◉",
	failed: "⊗",
	stopped: "⊘",
} as const satisfies Readonly<Record<UiState, string>>;

const ASCII_LIGHT: Readonly<Record<UiState, string>> = {
	pending: "o",
	running: "*",
	waiting: "?",
	done: "+",
	failed: "x",
	stopped: "#",
};

export const LIGHT_GLYPH: Readonly<Record<UiState, string>> = ascii ? ASCII_LIGHT : UNICODE_LIGHT;

/** Glyph marks: one cell wide in common terminals, none shared with a `GLYPH` state mark; the theme colours them. */
const TONE_GLYPH: Readonly<Record<"calm" | "caution" | "problem", string>> = ascii
	? { calm: "~", caution: "^", problem: "!" }
	: { calm: "≋", caution: "▲", problem: "◆" };
/** Sea emoji: the opt-in branding for the same three tones. */
const TONE_EMOJI = { calm: "🐚", caution: "🦀", problem: "🦈" } as const;
/** The mark of the main session in a terminal title. */
const TITLE_GLYPH = ascii ? "*" : "◈";
const TITLE_EMOJI = "🦑";

let emojiMarks = false;

/** Whether tone marks and the terminal title use emoji (width varies by terminal) instead of glyphs. Off by default. */
export function setEmojiMarks(enabled: boolean): void {
	emojiMarks = enabled;
}

/** The main session's mark in a terminal title: a glyph, or the squid emoji when emoji marks are on. */
export function titleMark(): string {
	return emojiMarks ? TITLE_EMOJI : TITLE_GLYPH;
}

/**
 * Marks for the tone of a notice, shown beside its state glyph and never instead of it: `calm` good news or a plain
 * note, `caution` a warning or trade-off, `problem` an error or risk. Read at use, so `setEmojiMarks` reaches them.
 */
export const TONE = {
	get calm(): string {
		return emojiMarks ? TONE_EMOJI.calm : TONE_GLYPH.calm;
	},
	get caution(): string {
		return emojiMarks ? TONE_EMOJI.caution : TONE_GLYPH.caution;
	},
	get problem(): string {
		return emojiMarks ? TONE_EMOJI.problem : TONE_GLYPH.problem;
	},
};

/** The one ellipsis, and the one separator between items on a line. */
export const ELLIPSIS = "…";
export const SEPARATOR = " · ";

/** Motion timings, in milliseconds. */
export const MOTION = {
	/** Spinner frame interval: each frame repaints the terminal (in VS Code also its renderer and the window server), so 5 a second. */
	spinnerMs: 200,
	/** How long a foreground spinner stays hidden after it starts: work that ends sooner never flashes one. */
	spinnerDelayMs: 200,
	/** A light band crossing a live label (thinking, the working verb); every band shares one epoch, so labels sweep in step. */
	shimmerPeriodMs: 2_000,
	/** How long a just-finished mark glows before it settles. */
	flashMs: 450,
	/** Frame interval of the done flash: smooth enough, on the spinner's beat so the two share wakeups. */
	glowFrameMs: 200,
	/** Step of decoration while the terminal is unfocused: it keeps moving, slowly, so a background session still looks alive. */
	unfocusedDecorMs: 500,
	/** A color moving from one state to the next (the editor border's tone): short enough not to delay the state it shows. */
	fadeMs: 240,
	/** Frame interval of a fade: six steps across `fadeMs`, a one-off cost per state change. */
	fadeFrameMs: 40,
	/** Frame interval of the one-time banner reveal: smooth enough for a wipe, a quarter of a 60 Hz redraw budget. */
	bannerFrameMs: 64,
	/** Longest the banner reveal may run. */
	bannerRevealMs: 600,
	/** Elapsed-time counters. */
	tickMs: 1_000,
} as const;

/** 1 at `since`, easing to 0 after `durationMs` (ease-out): how much a just-finished mark still glows. */
export function settle(now: number, since: number, durationMs: number = MOTION.flashMs): number {
	const t = Math.min(1, Math.max(0, (now - since) / durationMs));
	return (1 - t) * (1 - t);
}

// ---- clock.ts

/**
 * One clock for every animation and live counter. Owners subscribe instead of running their own timers; the clock runs
 * a single unref'd interval at the fastest cadence any subscriber needs, stops when the last one leaves, and in reduced
 * motion stops ticking decoration (spinners, shimmer, glow) while counters (elapsed seconds) keep their 1 s tick.
 * While the user scrolls, decoration holds still too, so its repaints do not compete with the scroll's frames. While
 * the terminal reports that it lost focus, decoration slows to a step every `MOTION.unfocusedDecorMs` (reduced motion
 * still stops it) and returns to full speed at once on focus back; counters keep their 1 s tick.
 */

/** `decor` moves for looks and freezes in reduced motion; `info` shows changing information and always ticks. */
export type AnimationKind = "decor" | "info";

export interface AnimationSubscription extends ClockSubscription {
	kind: AnimationKind;
}

/** No hold lasts longer than this; a hold further ahead of now than this can only come from a wall clock stepped back. */
const MAX_HOLD_AHEAD_MS = 10_000;

type Subscriber = ClockSubscriber<AnimationSubscription>;

class AnimationClock extends Clock<AnimationSubscription> {
	private reduced = false;
	/** Whether the terminal has focus; terminals without focus reports never leave `true`. */
	private focused = true;
	/** Decoration holds still until this time (`Date.now()`), e.g. while the user scrolls. */
	private heldUntil = 0;
	/** When the hold in progress began: decoration drawn from the clock shows this moment until the hold ends. */
	private heldSince = 0;
	/** Time advanced by exactly one cadence per tick: a frame index taken from it never repeats or skips with timer jitter. */
	private gridTime = 0;

	/** Freeze (`true`) or resume decoration. Counters keep ticking either way. */
	setReducedMotion(reduced: boolean): void {
		if (this.reduced === reduced) return;
		this.reduced = reduced;
		this.reschedule();
		// Let every frozen or resumed owner repaint once in its new state.
		const now = Date.now();
		// Callbacks may replace subscriptions; new owners wait for the next notification.
		const subscribers = [...this.subscribers];
		for (const subscriber of subscribers) {
			if (subscriber.options.kind !== "decor" || !this.subscribers.has(subscriber)) continue;
			subscriber.due = now + subscriber.everyMs;
			this.notify(subscriber, now);
		}
	}

	/**
	 * Record a focus report (`false`: the terminal lost focus). Unfocused, decoration steps every
	 * `MOTION.unfocusedDecorMs` at most; counters keep ticking. Focus back resumes the cadence and repaints decoration once.
	 */
	setFocused(focused: boolean): void {
		if (this.focused === focused) return;
		this.focused = focused;
		this.reschedule();
		if (!focused) return;
		const now = Date.now();
		// Callbacks may replace subscriptions; iterate a snapshot.
		const subscribers = [...this.subscribers];
		for (const subscriber of subscribers) {
			if (subscriber.options.kind !== "decor" || this.reduced || !this.subscribers.has(subscriber)) continue;
			subscriber.due = now + subscriber.everyMs;
			this.notify(subscriber, now);
		}
	}

	isReducedMotion(): boolean {
		return this.reduced;
	}

	/**
	 * Hold decoration still for `ms` from now (extending a hold in progress): its calls wait and resume on the first
	 * tick after the hold. Counters keep ticking, and owners still repaint for changes of their own.
	 */
	holdDecoration(ms: number): void {
		const now = Date.now();
		if (now >= this.heldUntil) this.heldSince = now;
		this.heldUntil = Math.max(this.heldUntil, now + Math.max(0, ms));
	}

	/**
	 * The time decoration drawn from the clock (a shimmer band, a spinner glyph picked by time) shows: now, or the start
	 * of a hold in progress, so a frame painted meanwhile (a counter's tick) draws it where it stopped.
	 */
	decorationTime(): number {
		const now = Date.now();
		return now < this.heldUntil ? this.heldSince : now;
	}

	/**
	 * The time a looping animation takes its frame from: while the clock ticks it moves by one cadence per tick, so a
	 * frame index `floor(frameTime() / everyMs)` advances once per tick even when ticks arrive late or early; it follows
	 * wall time after a stall. Held decoration shows the moment it stopped, as `decorationTime()` does.
	 */
	frameTime(): number {
		if (this.timer === undefined || Date.now() < this.heldUntil) return this.decorationTime();
		return this.gridTime;
	}

	protected override isLive(subscriber: Subscriber): boolean {
		return !(this.reduced && subscriber.options.kind === "decor");
	}

	/** The interval a subscriber is served at now: decoration is no faster than `unfocusedDecorMs` while unfocused. */
	protected override wantedMs(subscriber: Subscriber): number {
		if (subscriber.options.kind === "decor" && !this.focused) {
			return Math.max(subscriber.everyMs, MOTION.unfocusedDecorMs);
		}
		return subscriber.everyMs;
	}

	protected override timerStarted(now: number): void {
		this.gridTime = now;
	}

	/** Decoration steps by whole ticks so its motion is evenly spaced; counters keep their exact interval. */
	protected override stepMs(subscriber: Subscriber, wanted: number): number {
		return subscriber.options.kind === "decor" ? Math.max(1, Math.round(wanted / this.cadence)) * this.cadence : wanted;
	}

	protected override isDeferred(subscriber: Subscriber): boolean {
		return subscriber.options.kind === "decor" && Date.now() < this.heldUntil;
	}

	/** Drop the failing animation and report its error as a rejection, which the app shows without exiting. */
	protected override failed(subscriber: Subscriber, error: unknown): void {
		this.subscribers.delete(subscriber);
		this.reschedule();
		void Promise.reject(error);
	}

	protected override beforeTick(now: number): void {
		// Steady ticks advance the frame time by one cadence; a stall or a wall clock step puts it back on wall time.
		this.gridTime =
			now - this.gridTime > 2 * this.cadence || this.gridTime - now > this.cadence ? now : this.gridTime + this.cadence;
		// A wall clock stepped back leaves the hold far ahead of now: pull it in so decoration resumes within one interval.
		if (this.heldUntil - now > MAX_HOLD_AHEAD_MS) this.heldUntil = now;
	}
}

/** The process-wide animation clock. */
export const animationClock = new AnimationClock();

/**
 * The frame of a looping animation now: every spinner reads it, so all of them show the same frame and none keeps a
 * counter. It steps once per `everyMs` of the clock's frame time; undefined for no frames.
 */
export function spinnerFrame<T>(frames: readonly T[], everyMs: number = MOTION.spinnerMs): T | undefined {
	if (frames.length === 0) return undefined;
	return frames[Math.floor(animationClock.frameTime() / Math.max(1, everyMs)) % frames.length];
}
export type { AnimationClock };

// ---- shimmer.ts

export interface ShimmerOptions {
	/** Color of the text outside the band. */
	base: Color;
	/** Color at the center of the band. */
	peak: Color;
	mode: TerminalColorMode;
	/** Time of the frame, in milliseconds (default `animationClock.decorationTime()`); every shimmer on one clock moves in step. */
	now?: number;
	/** How long the band takes to cross the text and its padding (default 2000). */
	periodMs?: number;
	/** Half the band's width, in cells (default 5). */
	halfWidth?: number;
	/** Cells the band travels before and after the text, so it enters and leaves smoothly (default 10). */
	padding?: number;
}

/** Dim outside the band, bold at its center, normal weight between. */
function attributeAnsi(step: number): string {
	if (step === 0) return "\x1b[22;2m";
	return step >= STEPS / 2 ? "\x1b[22;1m" : "\x1b[22m";
}

/**
 * `text` painted with a soft light band sweeping left to right: each cell's color is `base` mixed toward `peak` by
 * a cosine falloff from the band's center. `text` must be plain (no escape sequences). Wide characters count as
 * their cell width.
 */
export function shimmerText(text: string, options: ShimmerOptions): string {
	const { base, peak, mode } = options;
	// Without color a shimmer has nothing to vary.
	if (text.length === 0 || mode === "none") return text;
	// 16 colors cannot mix a gradient: the band is bold on dim text instead.
	const attributes = mode === "16color";
	const periodMs = Math.max(1, options.periodMs ?? 2000);
	const halfWidth = Math.max(1, options.halfWidth ?? 5);
	const padding = Math.max(0, options.padding ?? 10);
	const width = visibleWidth(text);
	const span = width + 2 * padding;
	const phase = (((options.now ?? animationClock.decorationTime()) % periodMs) + periodMs) % periodMs;
	const center = (phase / periodMs) * span - padding;
	const ansi = new Map<number, string>();
	let out = "";
	let current: string | undefined;
	let cell = 0;
	for (const char of graphemeSegments(text)) {
		const distance = Math.abs(cell + 0.5 - center);
		const glow = distance >= halfWidth ? 0 : 0.5 * (1 + Math.cos((Math.PI * distance) / halfWidth));
		const step = Math.round(glow * STEPS);
		let code = ansi.get(step);
		if (code === undefined) {
			code = attributes
				? attributeAnsi(step)
				: foregroundAnsi(step === 0 ? base : mixColors(base, peak, step / STEPS), mode);
			ansi.set(step, code);
		}
		if (code !== current) {
			out += code;
			current = code;
		}
		out += char;
		cell += graphemeWidth(char);
	}
	return attributes ? `${out}\x1b[22m` : `${out}\x1b[39m`;
}
