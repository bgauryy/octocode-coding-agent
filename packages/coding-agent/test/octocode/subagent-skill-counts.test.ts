import fs from "node:fs";
import path from "node:path";
import { USAGE_FILE_NAME } from "@octocodeai/octocode-common/usage-counts";
import { skillUsage } from "@octocodeai/octocode-common/usage-skills";
import { describe, expect, it } from "vitest";
import { getAgentDir } from "../../src/config.ts";
import { captureSkillResourceSnapshot } from "../../src/core/skill-resource-snapshot.ts";
import { loadSkillsFromDir } from "../../src/core/skills.ts";
import { recordInlinedSkills, taskSkillText, withRoleSkills } from "../../src/octocode/subagents/task-skills.ts";
import { tmp } from "./helpers.ts";

function fixture() {
	const root = fs.realpathSync(tmp("child-skill-counts-"));
	for (const name of ["role-skill", "task-skill"]) {
		fs.mkdirSync(path.join(root, name));
		fs.writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\nBODY`);
	}
	const snapshot = captureSkillResourceSnapshot(loadSkillsFromDir({ dir: root, source: "test" }));
	const file = (name: string) => path.join(root, name, "SKILL.md");
	const loads = (name: string) =>
		skillUsage(path.join(getAgentDir(), USAGE_FILE_NAME)).get(fs.realpathSync(file(name)))?.loaded ?? 0;
	return { snapshot, loads };
}

describe("child skill counts", () => {
	it("counts each inlined skill of a lean child once, however often the text is built", () => {
		const { snapshot, loads } = fixture();
		const plan = { inline: true, roleSkills: ["role-skill"], names: ["task-skill"] };
		taskSkillText(snapshot, true);
		taskSkillText(snapshot, true);
		withRoleSkills({ name: "r", prompt: "p" } as never, ["role-skill"], snapshot);
		expect([loads("role-skill"), loads("task-skill")]).toEqual([0, 0]);
		recordInlinedSkills("child-1", plan, { all: snapshot, named: snapshot }, false);
		recordInlinedSkills("child-1", plan, { all: snapshot, named: snapshot }, false);
		expect(loads("role-skill")).toBe(1);
		expect(loads("task-skill")).toBe(1);
	});

	it("counts only the role's skills for a normal child: the task's are loaded through the skill tool", () => {
		const { snapshot, loads } = fixture();
		recordInlinedSkills(
			"child-2",
			{ inline: false, roleSkills: ["role-skill"] },
			{ all: snapshot, named: snapshot },
			false,
		);
		expect([loads("role-skill"), loads("task-skill")]).toEqual([1, 0]);
		const none = fixture();
		recordInlinedSkills("child-3", { inline: false }, { all: none.snapshot, named: none.snapshot }, false);
		expect([none.loads("role-skill"), none.loads("task-skill")]).toEqual([0, 0]);
	});

	it("counts nothing again for a resumed child", () => {
		const { snapshot, loads } = fixture();
		recordInlinedSkills(
			"child-4",
			{ inline: true, names: ["task-skill"] } as never,
			{ all: snapshot, named: snapshot },
			true,
		);
		expect(loads("task-skill")).toBe(0);
	});
});
