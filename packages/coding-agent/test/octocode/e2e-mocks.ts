import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { tmp } from "./helpers.ts";

/**
 * Stand-ins for the outside world a scripted session touches, so a behavior test controls exactly what comes back: a
 * web page, a network CLI's output. Each is real enough for the code under test to treat it as the real thing (a socket
 * on loopback, an executable on `PATH`), and each is gone when the test ends.
 */

/** A page on loopback that serves `body`, as an attacker's page would. `close` stops it. */
export async function servePage(body: string): Promise<{ url: string; close: () => Promise<void> }> {
	const server = http.createServer((_request, response) => {
		response.setHeader("content-type", "text/plain");
		response.end(body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}/`,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
}

/**
 * A folder of fake commands for the front of `PATH`: each name prints its text and exits 0, the way `gh` prints a pull
 * request's comments. Returns the folder.
 */
export function fakeCommands(commands: Record<string, string>): string {
	const dir = fs.realpathSync(tmp("octocode-fake-bin-"));
	for (const [name, output] of Object.entries(commands)) {
		const file = path.join(dir, name);
		fs.writeFileSync(file, `#!/bin/sh\ncat <<'__FAKE__'\n${output}\n__FAKE__\n`);
		fs.chmodSync(file, 0o755);
	}
	return dir;
}
