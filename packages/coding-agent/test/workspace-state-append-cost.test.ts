import { afterEach, describe, expect, it, vi } from "vitest";
import { appendWorkspaceEvent, createWorkspaceRuntimeState } from "../src/core/application/workspace-state.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

const event = (index: number, size: number) => ({
	at: index,
	type: "tool.result",
	text: `${index}:${"x".repeat(size)}`,
});

describe("workspace activity list", () => {
	it("measures each appended event once instead of the whole list on every append", () => {
		const store = createWorkspaceRuntimeState();
		const own = Array.from({ length: 1000 }, (_, index) => JSON.stringify({ ...event(index, 2000), id: index + 1 }));
		const stringify = vi.spyOn(JSON, "stringify");
		for (let index = 0; index < 1000; index++) appendWorkspaceEvent(store, event(index, 2000));
		const characters = stringify.mock.results.reduce(
			(sum, result) => sum + (typeof result.value === "string" ? result.value.length : 0),
			0,
		);
		stringify.mockRestore();
		const appended = own.reduce((sum, json) => sum + json.length, 0);
		// Each event is serialized a bounded number of times, however long the list it joins.
		expect(characters).toBeLessThanOrEqual(2 * appended);
		const { events, sequence } = store.getState();
		expect(sequence).toBe(1000);
		expect(events.at(-1)?.id).toBe(1000);
		expect(JSON.stringify(events).length).toBeLessThanOrEqual(262144);
		// The byte cap, not the count cap, decides here: the list keeps every event that fits, so the next older one
		// would cross it.
		expect(events.length).toBeLessThan(200);
		expect(JSON.stringify([JSON.parse(own[events[0].id - 2]), ...events]).length).toBeGreaterThan(262144);
	});

	it("keeps the newest 200 events and a single event larger than the byte cap", () => {
		const store = createWorkspaceRuntimeState();
		for (let index = 0; index < 250; index++) appendWorkspaceEvent(store, event(index, 10));
		expect(store.getState().events.map((item) => item.id)).toEqual(Array.from({ length: 200 }, (_, i) => i + 51));
		appendWorkspaceEvent(store, event(250, 300000));
		expect(store.getState().events.map((item) => item.id)).toEqual([251]);
		appendWorkspaceEvent(store, event(251, 10));
		expect(store.getState().events.map((item) => item.id)).toEqual([252]);
		// A list replaced elsewhere (a new session) starts measuring again from its own events.
		store.setState({ events: [] });
		for (let index = 0; index < 3; index++) appendWorkspaceEvent(store, event(index, 10));
		expect(store.getState().events.map((item) => item.id)).toEqual([253, 254, 255]);
	});
});
