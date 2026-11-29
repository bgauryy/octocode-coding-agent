/** @vitest-environment jsdom */
import type { HarnessList, HarnessPreview, HarnessRow, ResolvedAgentSpec } from "@octocodeai/octocode-contracts/config";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessPanel } from "../src/app/config/HarnessPanel.tsx";

afterEach(cleanup);

const agent: ResolvedAgentSpec = {
	id: "reviewer",
	description: "Finds bugs without source edits.",
	source: "built-in",
	execution: "specialist",
	model: { tier: "medium", thinking: "medium" },
	tools: [
		{ name: "bash", provenance: ["profile", "CORE_TOOLS"] },
		{ name: "file", provenance: ["CORE_TOOLS"] },
	],
	skills: {
		listed: ["a"],
		preload: ["a"],
		excludedCoordinatorOnly: [],
		listedFrom: "profile catalog",
		preloadFrom: "profile skills",
	},
	mcp: { servers: ["octocode"], deferRoles: [], serversFrom: "profile mcpServers", deferFrom: "none" },
	readOnly: true,
};
const rowOf = (over: Partial<HarnessRow> = {}): HarnessRow => ({
	id: "agent:reviewer",
	kind: "agent",
	label: "reviewer",
	detail: "specialist · built-in",
	description: agent.description,
	agent,
	on: true,
	setBy: "default",
	appliesWhen: "next-session",
	...over,
});
const main = rowOf({
	id: "agent:main",
	label: "main",
	locked: "The main session is not started by a coordinator.",
	agent: { ...agent, id: "main", execution: "coordinator", tools: [] },
});
const list: HarnessList = { rows: [main, rowOf()] };
const preview: HarnessPreview = {
	id: "agent:reviewer",
	label: "reviewer",
	items: 1,
	lines: ["agents.reviewer.enabled: (unset) -> false", "Applies: in the next session."],
	baseRevision: "absent",
};

describe("Harness panel agents", () => {
	it("lists agents in their own group with their description", async () => {
		render(<HarnessPanel api={{ list: vi.fn(async () => list), set: vi.fn() }} reloadKey="1" />);
		const agents = await screen.findByRole("list", { name: "Agents" });
		expect(within(agents).getByText("reviewer")).toBeInTheDocument();
		expect(within(agents).getAllByText("Finds bugs without source edits.")).toHaveLength(2);
		expect(within(agents).queryByRole("button", { name: "Turn off main" })).toBeNull();
	});

	it("shows the resolved definition read-only", async () => {
		render(<HarnessPanel api={{ list: vi.fn(async () => list), set: vi.fn() }} reloadKey="1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Show definition of reviewer" }));
		const view = screen.getByRole("group", { name: "Definition of reviewer" });
		expect(view).toHaveTextContent("specialist");
		expect(view).toHaveTextContent("read-only");
		expect(view).toHaveTextContent("medium tier");
		expect(view).toHaveTextContent("bash");
		expect(view).toHaveTextContent("profile, CORE_TOOLS");
		expect(view).toHaveTextContent("octocode");
		expect(within(view).queryByRole("textbox")).toBeNull();
		expect(within(view).queryByRole("button")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Hide definition of reviewer" }));
		expect(screen.queryByRole("group", { name: "Definition of reviewer" })).toBeNull();
	});

	it("previews the document edit and writes only after confirm, with the previewed revision", async () => {
		const set = vi.fn(async () => ({ rows: [main, rowOf({ on: false, setBy: "global" })] }));
		const api = { list: vi.fn(async () => list), set, preview: vi.fn(async () => preview) };
		render(<HarnessPanel api={api} reloadKey="1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Turn off reviewer" }));
		expect(api.preview).toHaveBeenCalledWith("agent:reviewer", undefined, { on: false, scope: "global" });
		expect(await screen.findByText(/agents\.reviewer\.enabled/)).toBeInTheDocument();
		expect(set).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Confirm turn off reviewer" }));
		expect(set).toHaveBeenCalledWith({ id: "agent:reviewer", on: false, scope: "global", baseRevision: "absent" });
		expect(await screen.findByRole("button", { name: "Turn on reviewer" })).toBeInTheDocument();
	});

	it("writes nothing when the agent preview is cancelled or refused", async () => {
		const set = vi.fn();
		const refusing = vi.fn(async () => {
			throw new Error("The workspace is not trusted.");
		});
		render(<HarnessPanel api={{ list: vi.fn(async () => list), set, preview: refusing }} reloadKey="1" />);
		await userEvent.click(await screen.findByRole("button", { name: "Turn off reviewer" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("not trusted");
		expect(set).not.toHaveBeenCalled();
	});
});
