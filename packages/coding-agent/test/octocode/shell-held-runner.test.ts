import { describe, expect, it } from "vitest";
import { formatterRun, opaqueRunner } from "../../src/octocode/team/tools/held-text.ts";

describe("opaqueRunner: a script, package script or program path outside quoted data", () => {
	it.each([
		"yarn test",
		"npm run build",
		"make all",
		"./x.sh",
		"cd src && ./x.sh",
		"bash x.sh",
		"sh -e x.sh",
		"FOO=1 yarn build",
		"sudo -u dev make",
		'bash -c "yarn test"',
		"bash -c 'cd x; ./run.sh'",
		'sh -ec "npm run lint"',
		'eval "make"',
		'echo "$(yarn build)"',
		'x=$(./gen.sh); echo "$x"',
		"npx some-tool",
		"echo a | ./x.sh",
		"echo `./x.sh`",
		'echo "`./x.sh`"',
		"echo `yarn test`",
		"x=`./gen.sh`; echo $x",
		'"./x.sh"',
		"'./x.sh' --go",
		'"yarn" test',
		'"make" all',
		'rg x f; "./run.sh"',
		'A=1 "./x.sh"',
		'env "./x.sh"',
		"set -eu\nsh scripts/check-structure.sh",
		"set -euo pipefail\n./scripts/check.sh",
		'set -eu\n"./x.sh"',
	])("asks for %j", (command) => {
		expect(opaqueRunner(command)).toBe(true);
	});
	it.each([
		'rg "x; ./y" src',
		"rg 'a | bash x.sh' src",
		'rg "foo" ./src',
		"rg -n 'yarn test' docs",
		'echo "make all"',
		'echo "[Showing lines] \\"; ./z"',
		"sed -n '1,5p' f.ts; echo '; ./a'",
		"rg 'x' ../../db/src/leases.ts",
		"git log --oneline",
		"yarn --version",
		"yarn oxfmt a.ts",
		"rg '`./x.sh`' src",
	])("does not ask for %j", (command) => {
		expect(opaqueRunner(command)).toBe(false);
	});
	it("treats an unclosed quote as data", () => {
		expect(opaqueRunner("rg 'a; ./b")).toBe(false);
	});

	it("detects formatter runs after newline boundaries, not inside quoted data", () => {
		expect(formatterRun("set -eu\nyarn oxfmt held/a.ts")).toBe(true);
		expect(formatterRun("rg 'yarn oxfmt\nyarn oxfmt' src")).toBe(false);
	});
});
