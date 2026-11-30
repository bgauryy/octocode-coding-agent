import { describe, expect, it } from "vitest";
import {
	REPEATED_WORK_TYPE,
	registerRepeatedWork,
	workShape,
} from "../../../src/octocode/monitor/attention/repeated-work.ts";
import { fakeCtx, fakeHost } from "../fake-host.ts";

const bash = (command: string, id = command) => ({
	role: "assistant",
	content: [{ type: "toolCall", id, name: "bash", arguments: { command } }],
});
const turnEnd = (messages: unknown[]) => ({
	type: "turn_end",
	context: { contextEntries: messages.map((message) => ({ messages: [message] })) },
});

function setup(settings: Record<string, unknown> = {}) {
	const fake = fakeHost(settings);
	registerRepeatedWork(fake.api);
	const ctx = fakeCtx({ cwd: process.cwd() });
	const notes = () =>
		fake.sent.filter((each: { message: { customType?: string } }) => each.message.customType === REPEATED_WORK_TYPE);
	return { fake, ctx, notes };
}

const runs = (count: number, make: (n: number) => string) =>
	Array.from({ length: count }, (_, n) => bash(make(n), `c${n}-${make(n)}`));

describe("workShape", () => {
	it("keeps the program, subcommand and leading options, not the changing targets", () => {
		expect(workShape("cd packages/a && npx foo-tool gen -c x.json out/y")).toBe("npx foo-tool");
		expect(workShape("npx foo-tool -c x.json")).toBe("npx foo-tool -c");
		expect(workShape("yarn workspace pkg run gen")).toBe("yarn run gen");
		expect(workShape("ssh host ls")).toBeUndefined();
		expect(workShape("ssh -p 22 host ls")).toBe("ssh -p");
		expect(workShape("python3 -m http.server 80")).toBe("python3 -m http.server");
		expect(workShape("docker compose up -d")).toBe("docker compose");
		// Routine reading and bookkeeping, and a bare program, are no procedure.
		for (const command of ["rg -n foo src", "git status --short", "sed -n 1,5p f", "make", "node a.js"])
			expect(workShape(command), command).toBeUndefined();
	});

	it("sees through wrappers, assignments, subshells, exports and quoted cd", () => {
		for (const command of [
			"sudo yarn foo-tool gen x",
			"time -p yarn foo-tool gen x",
			"nohup yarn foo-tool gen x",
			"nice -n 10 yarn foo-tool gen x",
			"env FOO=1 yarn foo-tool gen x",
			"CI=1 FOO='a b' yarn foo-tool gen x",
			"(yarn foo-tool gen x)",
			"export A=1; yarn foo-tool gen x",
			"A='x y' && yarn foo-tool gen x",
			"cd 'a b' && yarn foo-tool gen x",
			'cd "a b" && sudo time yarn foo-tool gen x',
			"yarn foo-tool gen x <<EOF\nbody\nEOF",
		])
			expect(workShape(command), command).toBe("yarn foo-tool");
		expect(workShape("npx -y foo-tool gen x")).toBe("npx foo-tool");
		expect(workShape("npx --yes foo-tool gen x")).toBe("npx foo-tool");
	});

	it("treats test, lint, format, typecheck and build loops as routine", () => {
		for (const command of [
			"vitest run -c x",
			"npx vitest run -c x test/a.ts",
			"jest --ci a",
			"mocha -r x a",
			"pytest -x a",
			"python -m pytest -x a",
			"tsc --noEmit -p x",
			"npx tsc --noEmit -p tsconfig.json",
			"oxlint --fix a",
			"npx oxlint a",
			"eslint --fix a",
			"biome check a",
			"yarn oxfmt a.ts",
			"prettier --write a",
			"ruff check a",
			"mypy --strict a",
			"cargo test -p x",
			"cargo clippy --all",
			"cargo check -p x",
			"cargo build --release",
			"go test ./...",
			"go vet ./...",
			"go build -o x",
			"yarn test x",
			"npm run lint",
			"yarn run check",
			"pnpm run build",
			"bun run format",
			"yarn typecheck",
			"CI=1 yarn test x",
		])
			expect(workShape(command), command).toBeUndefined();
		expect(workShape("cargo run -p x")).toBe("cargo run -p");
	});
});

describe("the repeated-work note", () => {
	it("tells the model once per shape when it reaches the threshold, never starting a turn", async () => {
		const { fake, ctx, notes } = setup();
		const four = runs(4, (n) => `npx foo-tool -c v.ts t${n}.json`);
		await fake.emit("turn_end", turnEnd(four), ctx);
		expect(notes()).toHaveLength(0);
		const five = [...four, bash("npx foo-tool -c v.ts t9.json", "c9")];
		await fake.emit("turn_end", turnEnd(five), ctx);
		expect(notes()).toHaveLength(1);
		expect(notes()[0].message.content).toContain("`npx foo-tool -c …` ran 5 times");
		expect(notes()[0].message.content).toContain("without their approval");
		expect(notes()[0].message.content).toContain("check for an existing one first");
		expect(notes()[0].options?.triggerTurn).toBe(false);
		expect(notes()[0].message.display).toBe(false);
		expect(fake.entries).toEqual([{ customType: REPEATED_WORK_TYPE, data: { shape: "npx foo-tool -c" } }]);
		// The same shape is not noted again, even after more runs.
		await fake.emit("turn_end", turnEnd([...five, ...runs(3, (n) => `npx foo-tool -c v.ts u${n}`)]), ctx);
		expect(notes()).toHaveLength(1);
	});

	it("notes at most two shapes a session, and nothing when turned off", async () => {
		const { fake, ctx, notes } = setup();
		const shapes = ["npx foo-tool gen", "yarn bar-tool", "docker compose up", "cargo run"];
		for (const shape of shapes) {
			const messages = shapes.slice(0, shapes.indexOf(shape) + 1).flatMap((each) => runs(5, (n) => `${each} f${n}/x`));
			await fake.emit("turn_end", turnEnd(messages), ctx);
		}
		expect(notes()).toHaveLength(2);

		const off = setup({ monitor: { repeatedWorkCalls: 0 } });
		await off.fake.emit("turn_end", turnEnd(runs(9, (n) => `yarn bar-tool f${n}/x`)), off.ctx);
		expect(off.notes()).toHaveLength(0);
	});

	it("does not note a routine loop, and nothing at threshold 0", async () => {
		const { fake, ctx, notes } = setup();
		await fake.emit("turn_end", turnEnd(runs(9, (n) => `yarn test f${n}`)), ctx);
		expect(notes()).toHaveLength(0);
		const off = setup({ monitor: { repeatedWorkCalls: 0 } });
		await off.fake.emit("turn_end", turnEnd(runs(9, (n) => `yarn foo-tool gen -c f${n}`)), off.ctx);
		expect(off.notes()).toHaveLength(0);
	});

	it("reads the first line of a multi-line command and renders the example without backticks", async () => {
		const { fake, ctx, notes } = setup();
		const messages = runs(5, (n) => `yarn foo-tool -c \`x${n}\` <<EOF\nbody ${n}\nEOF`);
		await fake.emit("turn_end", turnEnd(messages), ctx);
		expect(notes()).toHaveLength(1);
		const text: string = notes()[0].message.content;
		expect(text).toContain("`yarn foo-tool -c …` ran 5 times");
		expect(text).toContain("(latest: `yarn foo-tool -c 'x4'");
	});

	it("does not repeat a shape noted in a message before a resume", async () => {
		const { fake, ctx, notes } = setup();
		const earlier = { role: "custom", customType: REPEATED_WORK_TYPE, details: { shape: "yarn foo-tool" } };
		await fake.emit("turn_end", turnEnd([earlier, ...runs(6, (n) => `yarn foo-tool gen x${n}`)]), ctx);
		expect(notes()).toHaveLength(0);
	});

	it("does not repeat a shape recorded as a session entry", async () => {
		const { fake, ctx, notes } = setup();
		const branch = [{ type: "custom", customType: REPEATED_WORK_TYPE, data: { shape: "yarn foo-tool" } }];
		(ctx.sessionManager as { getBranch: () => unknown[] }).getBranch = () => branch;
		await fake.emit("turn_end", turnEnd(runs(6, (n) => `yarn foo-tool gen x${n}`)), ctx);
		expect(notes()).toHaveLength(0);
	});
});
