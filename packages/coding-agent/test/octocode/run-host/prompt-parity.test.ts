import type { TranscriptContext } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { captureChild, describeRequest } from "../agent-context/capture.ts";
import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { hostRuns, type PooledChild, pooledChild } from "./pool-harness.ts";

const open: PooledChild[] = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
});

describe.runIf(hostRuns)("a pooled child's first request", () => {
	for (const [name, role] of [
		["general", undefined],
		["reviewer", "reviewer"],
		["lean", "lean"],
	] as const) {
		it(`${name}: the prompt and tool declarations the runtime's run sends are the process child's`, async () => {
			const processSide = await captureChild(name, role);
			const child = await pooledChild(role);
			open.push(child);
			const contexts: TranscriptContext[] = [];
			child.faux.setResponses([
				(context: TranscriptContext) => {
					contexts.push(context);
					return fauxAssistantMessage("Done: ok");
				},
			]);
			await child.execute();
			expect(contexts.length).toBeGreaterThan(0);
			const request = { context: contexts[0] as never, roleVariant: new Set<string>(), deferred: [] };
			const pooled = describeRequest(name, "child", role, request, child.prepared.normalize);
			expect(pooled.sections).toEqual(processSide.sections);
			const shape = (tool: { name: string; description: string; parameters: unknown }) => ({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
			});
			expect(pooled.tools.map(shape)).toEqual(processSide.tools.map(shape));
		}, 120_000);
	}
});
