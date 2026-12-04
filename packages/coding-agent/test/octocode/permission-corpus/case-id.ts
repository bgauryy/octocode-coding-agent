import { createHash } from "node:crypto";
import type { CorpusCase } from "./types.ts";

/** The stable id of a case: its step and area, and a hash of the call, the facts and (when it has them) the layout and volume. */
export const caseId = (one: CorpusCase): string =>
	`${one.step}.${one.area}/${createHash("sha256")
		.update(
			JSON.stringify([
				one.step,
				one.area,
				one.tool,
				one.input,
				one.facts,
				// A case that needs the disk or the volume says so in its id; every other id is unchanged.
				...(one.layout ? [one.layout] : []),
				...(one.volume ? [one.volume] : []),
			]),
		)
		.digest("hex")
		.slice(0, 12)}`;
