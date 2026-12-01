import {
	animationClock,
	type Color,
	type Component,
	LIGHT_GLYPH,
	MOTION,
	mixColors,
	SPINNER,
	spinnerFrame,
	truncateToWidth,
	type TUI,
} from "@octocodeai/octocode-tui";
import { LIGHT_COLOR } from "../../theme/status.ts";
import type { Theme } from "../../theme/theme.ts";
import { formatDuration } from "../shared/format.ts";
import { isPendingPhase, phaseWords, type SessionPhase, type SessionPhaseStore } from "../shared/session-phase.ts";

function phaseSpinnerFrames(theme: Theme): string[] {
	let colors: Theme["colors"] | undefined;
	try {
		colors = theme.colors;
	} catch {
		colors = undefined;
	}
	const start = colors?.brandStart ?? colors?.accent ?? colors?.borderAccent ?? colors?.mdLink;
	if (!colors || !start || typeof theme.style !== "function") {
		return SPINNER.braille.map((frame) => theme.fg("accent", frame));
	}
	const mid = colors.brandMid ?? colors.borderAccent ?? start;
	const end = colors.brandEnd ?? colors.mdLink ?? mid;
	const stops = [start, mid, end];
	const along = (t: number): Color => {
		const scaled = Math.min(1, Math.max(0, t)) * (stops.length - 1);
		const index = Math.min(stops.length - 2, Math.floor(scaled));
		return mixColors(stops[index], stops[index + 1], scaled - index);
	};
	return SPINNER.braille.map((frame, index) => {
		const t = 1 - Math.abs(1 - (2 * index) / SPINNER.braille.length);
		return theme.style(frame, { fg: along(t), bold: true });
	});
}

/** The live line animates while the session waits on running work or a wake; a timer only counts down. */
const animates = (phase: SessionPhase) => phase.state === "waiting" || phase.state === "resuming";

/**
 * `⠹ Waiting on 4 agents · 1 bash (4m02s)`: one line above the editor, where the host's working indicator sits during a
 * run. It draws the phase (never shown during a run of the session's own: the host indicator does) and the job's clock:
 * it stands in for the working line, so it is the one loader then, drawing the working spinner's frame
 * (`spinnerFrames`; the solid green light in reduced motion) and the second counter on the animation clock. A phase
 * that holds still (a dialog, a timer) shows the needs-you light.
 */
export function phaseLine(tui: Pick<TUI, "requestRender">, theme: Theme, store: SessionPhaseStore) {
	const text = (): string | undefined => {
		const phase = store.phase();
		const now = Date.now();
		const words = isPendingPhase(phase) ? phaseWords(phase, now) : undefined;
		if (words === undefined) return undefined;
		const started = store.jobStartedAt();
		return `${words}${started === undefined ? "" : ` (${formatDuration(now - started)})`}`;
	};
	let shown = text();
	const stopSpinner = animationClock.subscribe(
		() => {
			if (animates(store.phase())) tui.requestRender();
		},
		{ everyMs: MOTION.spinnerMs, kind: "decor" },
	);
	const stopClock = animationClock.subscribe(
		() => {
			const next = text();
			if (next === shown) return;
			shown = next;
			tui.requestRender();
		},
		{ everyMs: MOTION.tickMs, kind: "info" },
	);
	const component: Component & { dispose(): void } = {
		render(width: number): string[] {
			const words = text();
			if (words === undefined) return [];
			const phase = store.phase();
			const still = !animates(phase) || animationClock.isReducedMotion();
			// Running work draws the working spinner's frame (its brand ramp); a reduced-motion frame is the solid light.
			const mark = animates(phase)
				? still
					? theme.fg(LIGHT_COLOR.running, LIGHT_GLYPH.running)
					: (spinnerFrame(phaseSpinnerFrames(theme)) ?? theme.fg(LIGHT_COLOR.running, LIGHT_GLYPH.running))
				: theme.fg(LIGHT_COLOR.waiting, LIGHT_GLYPH.waiting);
			return ["", truncateToWidth(` ${mark} ${theme.fg("muted", words)}`, Math.max(0, width), "…")];
		},
		invalidate: () => undefined,
		dispose(): void {
			stopSpinner();
			stopClock();
		},
	};
	return component;
}
