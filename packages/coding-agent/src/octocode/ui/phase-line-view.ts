import {
	animationClock,
	type Component,
	LIGHT_GLYPH,
	MOTION,
	spinnerFrame,
	truncateToWidth,
	type TUI,
} from "@octocodeai/octocode-tui";
import { LIGHT_COLOR } from "../../theme/status.ts";
import type { Theme } from "../../theme/theme.ts";
import { spinnerFrames } from "./chrome.ts";
import { formatDuration } from "../shared/format.ts";
import { isPendingPhase, phaseWords, type SessionPhase, type SessionPhaseStore } from "../shared/session-phase.ts";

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
					: (spinnerFrame(spinnerFrames(theme)) ?? theme.fg(LIGHT_COLOR.running, LIGHT_GLYPH.running))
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
