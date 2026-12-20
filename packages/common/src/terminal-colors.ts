/** Host-free terminal color, gradient, shimmer, design-token and animation-clock helpers. */

export { isColorForced } from "./force-color.ts";
export type { RgbColor, TerminalColorMode } from "./terminal-types.ts";

export {
	ANSI16_RGB,
	ansi16Code,
	linearSrgbToRgb,
	okhslToRgb,
	oklabToLinearSrgb,
	oklabToOkhslLightness,
	rgbToAnsi16,
	rgbToOkhsl,
	rgbToOklab,
	rgbToOklabLightness,
} from "./terminal-oklab.ts";
export {
	backgroundAnsi,
	colorToHex,
	colorToOkhsl,
	colorToOklch,
	colorToRgb,
	foregroundAnsi,
	indexedColor,
	isColorDisabled,
	mixColors,
	okhslColor,
	oklchColor,
	parseColor,
	rgbColor,
	styleText,
	styleTextWithAnsi,
} from "./terminal-color-model.ts";
export type {
	Color,
	ColorMixSpace,
	IndexedColor,
	OkhslChannels,
	OklchChannels,
	OklchColorValue,
	RgbColorValue,
	TextAttributes,
	TextStyle,
} from "./terminal-color-model.ts";
export {
	ELLIPSIS,
	GLYPH,
	LIGHT_GLYPH,
	MOTION,
	SEPARATOR,
	SPINNER,
	TONE,
	canBlendColors,
	createGradient,
	entityMark,
	isAsciiLocale,
	isEmojiMarksEnabled,
	setEmojiMarks,
	settle,
	titleMark,
} from "./terminal-design.ts";
export type { GradientOptions, UiState } from "./terminal-design.ts";
export { animationClock, shimmerText, spinnerFrame } from "./terminal-animation.ts";
export type { AnimationClock, AnimationKind, AnimationSubscription, ShimmerOptions } from "./terminal-animation.ts";
