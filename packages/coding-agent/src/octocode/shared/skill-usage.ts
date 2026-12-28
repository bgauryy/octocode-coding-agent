import { SkillUseRecorder } from "@octocodeai/octocode-common/usage-skills";
import { usageFilePath } from "./home.ts";

/**
 * Counts of the sessions that list and load each skill, in the usage file `octocode context list` reads. Each load site
 * (the `skill` tool, first use, a child's inlined skills, `/skill:name`) reports here; a session counts a skill once.
 */
const recorder = new SkillUseRecorder(usageFilePath);

export const recordSkillLoads = (sessionId: string, files: Iterable<string>): void =>
	recorder.record("loaded", sessionId, files);

export const recordSkillsListed = (sessionId: string, files: Iterable<string>): void =>
	recorder.record("listed", sessionId, files);
