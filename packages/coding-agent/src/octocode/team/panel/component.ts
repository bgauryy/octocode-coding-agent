import { animationClock, type Component, MOTION, type TuiMouseEvent } from "@octocodeai/octocode-tui";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import type { FeatureContext } from "../../../core/features/index.ts";
import type { WorkRow } from "../../shared/running-work.ts";
import { FINISHED_MS, type Finished } from "./compact.ts";
import { widgetRows } from "./layout.ts";

export interface PanelComponentState {
	readonly teamId: string | undefined;
	readonly members: () => Member[];
	readonly traffic: () => Traffic[];
	readonly finished: () => Finished[];
	readonly workItems: () => WorkRow[];
	readonly holdApply: (members: Member[], now: number) => Member[];
	readonly revision: () => number;
	readonly bumpRevision: () => void;
	readonly motionPrecise: () => boolean;
	readonly expanded: Set<string>;
}

/** Builds the legacy `setWidget` component factory for hosts without structured `setStatusWidgets`. */
export function createPanelWidgetFactory(
	ctx: FeatureContext,
	state: PanelComponentState,
	onBindRender: (fn: () => void) => void,
): (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: unknown) => Component {
	let owners: Array<string | undefined> = [];
	let drawn: { key: string; theme: unknown; lines: string[] } | undefined;
	let requestRender: (() => void) | undefined;

	const click = (event: TuiMouseEvent): { handled: true } | undefined => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const id = owners[event.y];
		if (id === undefined) return undefined;
		if (!state.expanded.delete(id)) state.expanded.add(id);
		state.bumpRevision();
		requestRender?.();
		return { handled: true };
	};

	return (tui, theme): Component => {
		requestRender = () => tui.requestRender();
		onBindRender(requestRender);
		return {
			render: (width: number) => {
				const now = Date.now();
				const rows = tui.terminal?.rows;
				const staticMarks = ctx.mode === "terminal-client";
				const animatesLight = !staticMarks && state.motionPrecise() && !animationClock.isReducedMotion();
				const tick = animatesLight ? Math.floor(now / MOTION.spinnerMs) : Math.floor(now / 1000);
				const key = `${state.revision()}|${tick}|${width}|${rows}|${state.motionPrecise()}|${staticMarks}`;
				if (drawn?.key === key && drawn.theme === theme) return drawn.lines;
				const members = state.holdApply(state.members(), now);
				const singleChild =
					members.filter((m) => m.id !== state.teamId && Boolean(m.parentId)).length +
						state.finished().filter((entry) => now - entry.at <= FINISHED_MS).length <=
					1;
				const result = widgetRows(
					members,
					state.teamId,
					now,
					theme as never,
					width,
					state.traffic(),
					rows,
					state.finished(),
					state.workItems(),
					state.motionPrecise(),
					staticMarks && singleChild ? "all" : state.expanded,
					staticMarks,
				);
				owners = result.owners;
				drawn = { key, theme, lines: result.lines };
				return result.lines;
			},
			handleMouse: (event: TuiMouseEvent) => click(event),
			invalidate: () => {
				drawn = undefined;
			},
		};
	};
}
