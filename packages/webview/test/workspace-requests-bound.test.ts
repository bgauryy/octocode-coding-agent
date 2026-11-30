import { expect, it } from "vitest";
import { createWorkspaceStore } from "../src/state.ts";

it("keeps the request map bounded as settled requests accumulate, without dropping one still being sent", () => {
	const store = createWorkspaceStore();
	// A request in flight before the others: its control must keep showing it as sending.
	store.getState().setRequest("implement:B0:1", { id: "inflight", status: "sending", message: "Sending…" });
	for (let index = 1; index <= 1000; index++) {
		const key = `implement:B${index}:${index}`;
		store.getState().setRequest(key, { id: `r${index}`, status: "sending", message: "Sending…" });
		store.getState().setRequest(key, { id: `r${index}`, status: index % 2 ? "accepted" : "failed", message: "done" });
	}
	const requests = store.getState().requests;
	expect(Object.keys(requests).length).toBeLessThanOrEqual(100);
	expect(requests["implement:B1000:1000"]).toEqual({ id: "r1000", status: "failed", message: "done" });
	expect(requests["implement:B0:1"]?.status).toBe("sending");
	expect(requests["implement:B1:1"]).toBeUndefined();
});
