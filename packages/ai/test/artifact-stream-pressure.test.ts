import { expect, it } from "vitest";
import { measureArtifactStream } from "./artifact-stream-cases.ts";

it("bounds native artifact previews while retaining the exact finished input", () => {
	const result = measureArtifactStream();
	expect(result.chunks).toBeGreaterThan(2000);
	expect(result.updates).toBeLessThan(200);
	expect(result.renderedChars).toBeLessThan(4 * 1024 * 1024);
});

it("flushes delayed native artifact input when a stream is interrupted before block stop", () => {
	expect(measureArtifactStream(undefined, true).exactFinalInput).toBe(true);
});
