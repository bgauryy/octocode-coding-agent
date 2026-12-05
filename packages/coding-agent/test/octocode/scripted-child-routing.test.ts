import { describe, expect, it } from "vitest";
import { script, startEndpoint, WAITING_FOR_SCRIPT_MESSAGE } from "./e2e-real-process-harness.ts";

describe("scripted child message routing", () => {
	it.each([
		"Subagent snowy-otter reported done: child result",
		"Started snowy-otter (general), running in the background.",
		"Queued snowy-otter (general), waiting for capacity.",
		"snowy-otter (general) is still running after 15s, so it continues in the background; its report arrives as a message.",
		"snowy-otter (general) asked a question, so it continues in the background; its report arrives as a message.",
	])("keeps the child binding from %s", async (result) => {
		const endpoint = await startEndpoint();
		try {
			const response = await fetch(`${endpoint.url}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "scripted/model",
					tools: [{ function: { name: "sendMessage" } }],
					messages: [
						{
							role: "user",
							content: script([
								{ tool: "agent", args: { goal: "work", task: "work" } },
								{ tool: "sendMessage", args: { to: ["{{CHILD}}"], message: "one more" } },
							]),
						},
						{ role: "assistant", content: "" },
						{ role: "tool", content: result },
					],
				}),
			});
			expect(response.ok).toBe(true);
			const frame = (await response.text()).split("\n").find((line) => line.startsWith("data: {"));
			const payload = JSON.parse(frame!.slice(6));
			const call = payload.choices[0].delta.tool_calls[0];
			expect(call.function.name).toBe("sendMessage");
			expect(JSON.parse(call.function.arguments).to).toEqual(["snowy-otter"]);
		} finally {
			await endpoint.close();
		}
	});
});

it("waits for an actual report without consuming the dependent tool step", async () => {
	const endpoint = await startEndpoint();
	try {
		const messages = [
			{
				role: "user",
				content: script([
					{ tool: "agent", args: { goal: "work", task: "work" } },
					{
						tool: "coordinate",
						args: { action: "merge", id: "{{CHILD}}" },
						afterMessage: "done: isolated-child-finished",
					},
					{ text: "finished" },
				]),
			},
			{ role: "assistant", content: "" },
			{
				role: "tool",
				content:
					"snowy-otter (general) is still running after 15s, so it continues in the background; its report arrives as a message.",
			},
		];
		const answer = async () => {
			const response = await fetch(`${endpoint.url}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "scripted/model", tools: [{ function: { name: "coordinate" } }], messages }),
			});
			expect(response.ok).toBe(true);
			const frame = (await response.text()).split("\n").find((line) => line.startsWith("data: {"));
			return JSON.parse(frame!.slice(6)).choices[0].delta;
		};
		expect((await answer()).content).toBe(WAITING_FOR_SCRIPT_MESSAGE);
		messages.push({ role: "assistant", content: WAITING_FOR_SCRIPT_MESSAGE });
		messages.push({ role: "user", content: "Background subagent snowy-otter reported done: isolated-child-finished" });
		const call = (await answer()).tool_calls[0].function;
		expect(call.name).toBe("coordinate");
		expect(JSON.parse(call.arguments)).toMatchObject({ action: "merge", id: "snowy-otter" });
		expect(endpoint.requests.map((request) => request.step)).toEqual([1, 1]);
	} finally {
		await endpoint.close();
	}
});
