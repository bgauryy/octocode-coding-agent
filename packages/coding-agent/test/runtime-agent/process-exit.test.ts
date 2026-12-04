import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { isRustCoreNapiAvailable } from "../../src/core/rust-core/napi-bridge.ts";

const RESOLVER = pathToFileURL(fileURLToPath(new URL("../../scripts/source-resolver.ts", import.meta.url))).href;
const SCRIPT = fileURLToPath(new URL("./fixtures/prompt-once.ts", import.meta.url));

it.skipIf(!isRustCoreNapiAvailable())(
	"a process whose only pending work is a runtime run waits for it and ends normally",
	() => {
		const child = spawnSync(process.execPath, ["--no-warnings", "--import", RESOLVER, SCRIPT], {
			encoding: "utf8",
			timeout: 60_000,
		});
		expect(child.stderr).not.toContain("Error");
		expect(child.status).toBe(0);
		expect(child.stdout).toContain("settled 2");
	},
);
