import type { TerminalAgentsWidget } from "@octocodeai/octocode-contracts";
import type { ClientUiEvent } from "../../src/core/features/types/ui.ts";
import { fakeCtx } from "./fake-host.ts";

/** Record the same widget patches and click events as the terminal client. */
export function panelCtx(options: Parameters<typeof fakeCtx>[0]) {
	let listen: ((event: ClientUiEvent) => unknown) | undefined;
	const ctx = fakeCtx({
		...options,
		ui: {
			onClientEvent(fn) {
				listen = fn;
				return () => {
					listen = undefined;
				};
			},
			...options.ui,
		},
	});
	const patches: (TerminalAgentsWidget | null)[] = [];
	ctx.ui.setStatusWidgets = ({ agents }) => {
		if (agents === undefined) return;
		patches.push(agents);
		if (agents) ctx.ui.widgets.set("octocode-agents", agents);
		else ctx.ui.widgets.delete("octocode-agents");
	};
	const widget = () => patches.at(-1);
	const row = (id: string) => widget()?.rows.find((item) => item.id === id);
	return Object.assign(ctx, {
		patches,
		widget,
		row,
		clickAgent(id: string) {
			const line = row(id)?.lineIndex;
			if (line === undefined) throw new Error("Missing clickable agent row");
			listen?.({ type: "widget.click", key: "octocode-agents", line });
		},
	});
}
