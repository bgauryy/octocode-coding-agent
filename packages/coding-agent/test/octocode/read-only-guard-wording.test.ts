import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { READ_ONLY_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { readOnlyRoleRefusal } from "../../src/octocode/permission/read-only-role.ts";
import { shellParserReady } from "../../src/octocode/permission/shell/mutation.ts";
import { getOctocodeHome } from "../../src/config.ts";
import { shellMode, shellRefusal } from "../../src/octocode/permission/shell-mode.ts";
import { tmp } from "./helpers.ts";

/** A read-only role reads with `sed -n` and awk; the refusals for a real write or an unreadable command stay, and name what blocked. */

beforeAll(shellParserReady);

function repo(): string {
	const dir = fs.realpathSync(tmp());
	execSync("git init -q", { cwd: dir });
	fs.mkdirSync(path.join(dir, "src"));
	fs.writeFileSync(path.join(dir, "src/a.ts"), "original");
	return dir;
}
const env = { [SUBAGENT_ENV]: "1", [READ_ONLY_ENV]: "1" };
const refusal = (command: string) => readOnlyRoleRefusal({ toolName: "bash", input: { command } }, repo(), env);

describe("read-only role: sed and awk that only read", () => {
	it.each([
		[`sed -n "$((1+1))p" src/a.ts`],
		[`n=3; sed -n "$((n+1))p" src/a.ts`],
		[`sed -n '1,5p' src/a.ts`],
		[`awk 'NR==2 {print $1}' src/a.ts`],
		[`n=3; sed -n "$((n-3)),$((n+4))p" src/a.ts`],
	])("allows %j", (command) => {
		expect(refusal(command)).toBeUndefined();
	});

	it("names the token that blocked a read, not a write", () => {
		const awk = refusal(`awk '/a|b/ {print}' src/a.ts`) ?? "";
		expect(awk).toContain("`|`");
		expect(awk).not.toMatch(/shell write/);
		const sed = refusal(`sed -n "$(echo 1)p" src/a.ts`) ?? "";
		expect(sed).toContain("sed's script");
		expect(sed).not.toMatch(/shell write/);
	});

	it.each([
		[`x='a[$(touch f)]'; sed -n "$((x))p" src/a.ts`],
		[`sed -n "$(echo w out)p" src/a.ts`],
		[`sed -n "$((1))w out.txt" src/a.ts`],
	])("still refuses a script the guard cannot read: %j", (command) => {
		expect(refusal(command)).toMatch(/read-only role/);
	});

	it.each([[`sed -i 's/a/b/' src/a.ts`], [`sed -n 'w out.txt' src/a.ts`], [`awk '{ print > "src/a.ts" }' src/a.ts`]])(
		"still refuses the write %j",
		(command) => {
			expect(refusal(command)).toMatch(/read-only role/);
		},
	);
});

describe("the state-folder refusal of a relative write", () => {
	// Two levels below the folder that holds the state folder: `../../.octocode/…` lands in it unless a `cd` moved first.
	const deep = path.join(path.dirname(getOctocodeHome()), "proj", "sub");
	const toState = path.relative(deep, path.join(getOctocodeHome(), "config.json"));
	const reply = (command: string) => {
		const answer = shellMode({ toolName: "bash", input: { command } }, deep, "workspace");
		return answer ? shellRefusal(answer) : undefined;
	};

	it("follows `cd dir &&`, and says what the guard follows when a relative path lands in the state folder", () => {
		expect(reply(`cd pkg && echo x > ${toState}`)).toBeUndefined();
		const direct = reply(`echo x > ${toState}`) ?? "";
		expect(direct).toMatch(/state folder/);
		expect(direct).toContain("`&&`");
	});

	it("keeps the plain reply for an absolute spelling", () => {
		const absolute = reply(`echo x > ${path.join(getOctocodeHome(), "config.json")}`) ?? "";
		expect(absolute).toMatch(/Ask the user to change it themselves\.$/);
		expect(absolute).not.toContain("relative");
	});
});
