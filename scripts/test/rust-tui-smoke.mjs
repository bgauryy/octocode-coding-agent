#!/usr/bin/env node
/**
 * End-to-end smoke test of the Rust terminal UI with the real client binary and the real host, run from source.
 * A local OpenAI-compatible server gives deterministic replies (and a tool call); an isolated HOME holds a `faux`
 * provider; the session runs with the Rust terminal UI in a private tmux server and is driven with `send-keys`.
 * Each scenario prints PASS or FAIL; the captured screens go to the output folder. Exits 1 when any scenario fails.
 *
 * usage: node scripts/test/rust-tui-smoke.mjs [--bin <client>] [--out <dir>] [--keep] [--only <name part>]
 * Needs tmux and a built client (`cargo build --release -p octocode-tui`).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const binary = resolve(
	option("--bin") ?? process.env.OCTOCODE_RUST_TUI_BIN ?? join(ROOT, "target/release/octocode-tui"),
);
const work = mkdtempSync(join(tmpdir(), "octocode-rust-tui-smoke-"));
const out = resolve(option("--out") ?? join(work, "screens"));
const socket = `octocode-rtui-smoke-${process.pid}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

if (spawnSync("tmux", ["-V"]).status !== 0) {
	console.error("rust-tui-smoke: tmux is not installed");
	process.exit(2);
}
if (!existsSync(binary)) {
	console.error(`rust-tui-smoke: no client at ${binary}; run cargo build --release -p octocode-tui`);
	process.exit(2);
}

// --- The model: the user text of this turn picks the reply ---------------------------------------------------------
function reply(messages) {
	if (messages.at(-1)?.role === "tool") return { text: "Tool finished. END-TOOL" };
	// The last line the user typed (`[src terminal:…]`); the host adds notes of its own as other `[…]` user messages.
	const text =
		messages
			.filter((message) => message.role === "user")
			.map((message) =>
				typeof message.content === "string"
					? message.content
					: (message.content ?? []).map((part) => part.text ?? "").join(""),
			)
			.filter((part) => part.startsWith("[src terminal") || !part.startsWith("["))
			.at(-1) ?? "";
	if (/\bslow\b/.test(text)) return { words: Array.from({ length: 150 }, (_, i) => `w${i} `), delay: 400 };
	if (/\btool\b/.test(text))
		return {
			tool: {
				command: "printf 'tool-line-1\\ntool-line-2\\ntool-line-3\\ntool-line-4\\ntool-line-5\\ntool-line-6\\n'",
				reason: "print six lines",
			},
		};
	const lines = /\blines:(\d+)\b/.exec(text);
	if (lines)
		return { text: `${Array.from({ length: Number(lines[1]) }, (_, i) => `line ${i + 1}`).join("\n\n")}\n\nEND-LINES` };
	if (/\bmd\b/.test(text))
		return {
			text: "## Faux heading\n\nSome **bold** text.\n\n```js\nconst answer = 42;\n```\n\n| Name | Value |\n| ---- | ----- |\n| alpha | 1 |\n\nEND-MD",
		};
	return { text: "Hello from faux. END-HI" };
}

const chunk = (delta, finish = null) => ({
	id: "faux",
	object: "chat.completion.chunk",
	created: 0,
	model: "faux-1",
	choices: [{ index: 0, delta, finish_reason: finish }],
});
const server = createServer((request, response) => {
	let body = "";
	request.on("data", (data) => (body += data));
	request.on("end", async () => {
		const plan = reply(JSON.parse(body || "{}").messages ?? []);
		response.writeHead(200, { "content-type": "text/event-stream" });
		let closed = false;
		response.on("close", () => (closed = true));
		const send = (value) => !closed && response.write(`data: ${JSON.stringify(value)}\n\n`);
		send(chunk({ role: "assistant", content: "" }));
		if (plan.tool) {
			send(
				chunk({
					tool_calls: [
						{
							index: 0,
							id: `call_${Date.now()}`,
							type: "function",
							function: { name: "bash", arguments: JSON.stringify(plan.tool) },
						},
					],
				}),
			);
			send(chunk({}, "tool_calls"));
		} else {
			for (const piece of plan.words ?? plan.text.match(/[\s\S]{1,24}/g) ?? []) {
				if (closed) return;
				send(chunk({ content: piece }));
				await sleep(plan.delay ?? 10);
			}
			send(chunk({}, "stop"));
		}
		send({ ...chunk({}), choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
		if (!closed) response.end("data: [DONE]\n\n");
	});
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const port = server.address().port;

// --- An isolated home and a trusted project --------------------------------------------------------------------------
const home = join(work, "home");
const agentDir = join(home, ".octocode/octocodecode");
mkdirSync(agentDir, { recursive: true });
const model = {
	id: "faux-1",
	name: "faux-1",
	contextWindow: 128000,
	maxTokens: 4096,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
writeFileSync(
	join(agentDir, "models.json"),
	JSON.stringify({
		providers: {
			faux: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "faux", models: [model] },
		},
	}),
	{ mode: 0o600 },
);
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
const cli = [
	"--import",
	join(ROOT, "packages/coding-agent/scripts/source-resolver.ts"),
	join(ROOT, "packages/coding-agent/src/cli.ts"),
];
const env = { ...process.env, HOME: home, OCTOCODE_OFFLINE: "1" };
/** A trusted git folder of its own for each session, so every run starts a new session. */
function newProject(name) {
	const project = join(work, name);
	mkdirSync(join(project, "src"), { recursive: true });
	writeFileSync(join(project, "README.md"), "hello\n");
	writeFileSync(join(project, "src/alpha.ts"), "export const a = 1;\n");
	execFileSync("git", ["init", "-q"], { cwd: project });
	execFileSync(process.execPath, [...cli, "trust", "add", project, "--yes"], { env, stdio: "ignore" });
	return project;
}

// --- tmux ---------------------------------------------------------------------------------------------------------------
const tmux = (...rest) => execFileSync("tmux", ["-L", socket, ...rest], { encoding: "utf8" });
const screen = () => tmux("capture-pane", "-p", "-t", "main");
const keys = (...rest) => tmux("send-keys", "-t", "main", ...rest);
const type = (text) => keys("-l", text);
async function waitFor(pattern, ms = 20_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (pattern.test(screen())) return true;
		await sleep(200);
	}
	return false;
}
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
function startSession(project, extraEnv = {}) {
	spawnSync("tmux", ["-L", socket, "kill-server"]);
	const vars = { HOME: home, OCTOCODE_OFFLINE: "1", OCTOCODE_TUI: "rust", OCTOCODE_RUST_TUI_BIN: binary, ...extraEnv };
	const command = `env ${Object.entries(vars)
		.map(([key, value]) => `${key}=${quote(value)}`)
		.join(
			" ",
		)} ${quote(process.execPath)} ${cli.map(quote).join(" ")}; echo EXIT=$?; stty -a | tr ' ' '\\n' | grep -E '^-?(icanon|echo|isig)$' | tr '\\n' ' '; echo; exec sleep 100000`;
	tmux("-f", "/dev/null", "new-session", "-d", "-s", "main", "-x", "120", "-y", "40", "-c", project, command);
}
/**
 * The processes this run's pane started, by walking down from the pane's shell: other sessions on the machine (another
 * smoke run, a developer's own client) run the same binary and the same CLI, so a match on the command line alone can
 * name one of theirs, and killing it would leave this session's client running.
 */
function paneProcesses() {
	const pane = tmux("display-message", "-p", "-t", "main", "#{pane_pid}").trim();
	const table = spawnSync("ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8" })
		.stdout.split("\n")
		.flatMap((line) => {
			const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
			return row ? [{ pid: row[1], ppid: row[2], command: row[3] }] : [];
		});
	const found = [];
	for (const parents = [pane]; parents.length > 0;) {
		const parent = parents.shift();
		for (const row of table)
			if (row.ppid === parent) {
				found.push(row);
				parents.push(row.pid);
			}
	}
	return found;
}
/** This session's one process whose command line contains `part`; undefined when there is none, an error for two. */
function paneProcess(part) {
	const matches = paneProcesses().filter((row) => row.command.includes(part));
	if (matches.length > 1) throw new Error(`${matches.length} processes in the pane match ${part}`);
	return matches[0]?.pid;
}
const clientPid = () => paneProcess(`${binary} --ipc-fd`);
const hostPid = () => paneProcess(cli.at(-1));
// `ps -o time=`: `M:SS.ss` on macOS, `[DD-]HH:MM:SS` on Linux.
const cpuSeconds = (pid) =>
	spawnSync("ps", ["-o", "time=", "-p", pid], { encoding: "utf8" })
		.stdout.trim()
		.replace(/^(\d+)-/, (_, days) => `${Number(days) * 24}:`)
		.split(":")
		.reduce((total, part) => total * 60 + Number(part), 0);

// --- Scenarios -----------------------------------------------------------------------------------------------------------
mkdirSync(out, { recursive: true });
const results = [];
const only = option("--only");
async function scenario(name, run) {
	if (only && !name.includes(only)) return;
	let ok = false;
	let detail = "";
	try {
		const outcome = await run();
		ok = outcome === true;
		if (typeof outcome === "string") detail = outcome;
	} catch (error) {
		detail = error instanceof Error ? error.message : String(error);
	}
	let captured = "";
	try {
		captured = screen();
	} catch (error) {
		// The pane is gone (the session ended): there is no screen to keep.
		captured = `no screen: ${error instanceof Error ? error.message : String(error)}`;
	}
	writeFileSync(join(out, `${results.length + 1}-${name.replace(/\W+/g, "-")}.txt`), captured);
	results.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
}
const idleFooter = /○ faux-1/;
const editorRow = (text) => text.split("\n").find((row) => row.includes("╭── octocode")) ?? "";

startSession(newProject("main"));
await scenario("startup shows the editor and footer, no activity-log rows", async () => {
	if (!(await waitFor(idleFooter, 40_000))) return "no idle footer";
	return /System · (Model|Thinking level|Feature state|Turn started|Warnings changed)/.test(screen())
		? "activity-log rows drawn"
		: true;
});
await scenario("prompt is sent and the reply streams", async () => {
	type("hi there");
	keys("Enter");
	return (await waitFor(/END-HI/)) && /hi there/.test(screen());
});
await scenario("markdown reply draws a code block and a table", async () => {
	type("md please");
	keys("Enter");
	if (!(await waitFor(/END-MD/))) return "no reply";
	const text = screen();
	return /const answer = 42;/.test(text) && /┌/.test(text) && /│ alpha/.test(text) && !/```/.test(text);
});
await scenario("tool card collapses and expands", async () => {
	type("tool please");
	keys("Enter");
	if (!(await waitFor(/END-TOOL/))) return "no tool turn";
	// The output's own rows (the command in the card's title names them too).
	const outputRow = /^\s+tool-line-6\s*$/m;
	if (!/Bash\(printf/.test(screen()) || outputRow.test(screen())) return "card not collapsed";
	keys("C-o");
	const expanded = await waitFor(outputRow, 5000);
	keys("C-o");
	return expanded;
});
await scenario("! command draws its card below the earlier output", async () => {
	type("!echo shell-ok-$((6*7))");
	keys("Enter");
	if (!(await waitFor(/! echo shell-ok/))) return "no shell card";
	const rows = screen().split("\n");
	const card = rows.findIndex((row) => row.includes("! echo shell-ok"));
	const before = rows.findIndex((row) => row.includes("END-TOOL"));
	return card > before && !/System · shell-ok/.test(screen());
});
await scenario("working status counts in the editor border and Esc interrupts", async () => {
	type("slow please");
	keys("Enter");
	// The status sits in the editor's top border, its clock right before the rule (Node's `renderInBorder`).
	if (!(await waitFor(/\(\d+s\) ─/, 10_000))) return "no working status in the editor border";
	// Mid-stream, as a reader stops a long reply.
	if (!(await waitFor(/w3 /, 10_000))) return "the reply did not stream";
	keys("Escape");
	return (await waitFor(/Interrupted/, 10_000)) && (await waitFor(idleFooter, 10_000));
});
await scenario("scroll up, then jump to the bottom", async () => {
	type("lines:120");
	keys("Enter");
	if (!(await waitFor(/END-LINES/))) return "no long reply";
	keys("PageUp");
	keys("PageUp");
	if (!(await waitFor(/rows below/, 5000))) return "did not scroll";
	keys("C-End");
	await sleep(500);
	return !/rows below/.test(screen());
});
await scenario("sending while scrolled up jumps to the reply", async () => {
	keys("PageUp");
	await waitFor(/rows below/, 5000);
	type("hi again");
	keys("Enter");
	if (!(await waitFor(/hi again/))) return "no prompt row";
	await waitFor(idleFooter);
	await sleep(500);
	return !/rows below/.test(screen());
});
await scenario("slash popup runs /hotkeys", async () => {
	type("/hot");
	if (!(await waitFor(/also \/hotkeys/, 5000))) return "no popup";
	keys("Enter");
	const shown = await waitFor(/Keyboard Shortcuts/, 5000);
	keys("Escape");
	await sleep(300);
	return shown && !/Keyboard Shortcuts/.test(screen());
});
await scenario("an approval dialog is answered", async () => {
	keys("BTab");
	keys("BTab");
	if (!(await waitFor(/⏸ (permission: )?manual/, 5000))) return "permission did not cycle to manual";
	type("tool again");
	keys("Enter");
	if (!(await waitFor(/Run this command\?/))) return "no dialog";
	keys("Enter");
	if (!(await waitFor(idleFooter))) return "turn did not end";
	return (screen().match(/END-TOOL/g) ?? []).length >= 1 && !/Run this command\?/.test(screen());
});
await scenario("a resize to 40 columns and back reflows", async () => {
	tmux("resize-window", "-t", "main", "-x", "40", "-y", "40");
	await sleep(1000);
	const narrow = [...editorRow(screen())].length;
	tmux("resize-window", "-t", "main", "-x", "120", "-y", "40");
	await sleep(1000);
	const wide = [...editorRow(screen())].length;
	return narrow > 0 && narrow <= 40 && wide > 100 ? true : `editor ${narrow} then ${wide} columns`;
});
await scenario("an idle client uses no CPU", async () => {
	const pid = clientPid();
	if (!pid) return "no client process";
	const before = cpuSeconds(pid);
	await sleep(5000);
	const used = cpuSeconds(pid) - before;
	return used < 0.05 ? true : `${used.toFixed(2)} s in 5 s`;
});
await scenario("Ctrl+C twice exits with the resume hint and a sane terminal", async () => {
	if (!(await waitFor(idleFooter))) return "not idle";
	keys("C-c");
	await sleep(300);
	keys("C-c");
	if (!(await waitFor(/EXIT=\d+/, 15_000))) return "did not exit";
	const text = screen();
	const modes = text.split("\n").find((row) => /\bicanon\b/.test(row)) ?? "";
	return /To resume this session: /.test(text) && /EXIT=0/.test(text) && !/-icanon|-echo\b/.test(modes)
		? true
		: `terminal modes: ${modes || "unknown"}`;
});

startSession(newProject("crash"));
await scenario("a killed client hands the session to the Node UI", async () => {
	if (!(await waitFor(idleFooter, 40_000))) return "no start";
	type("hi there");
	keys("Enter");
	if (!(await waitFor(/END-HI/))) return "no reply";
	const pid = clientPid();
	if (!pid) return "no client process";
	process.kill(Number(pid), "SIGKILL");
	if (!(await waitFor(/Resumed /, 30_000))) {
		// Where the host waits: its stack (macOS `sample`) beside the screens.
		const host = hostPid();
		if (host && process.platform === "darwin")
			spawnSync("sample", [host, "2", "-file", join(out, "host-stack.txt")], { stdio: "ignore" });
		return `the Node UI did not resume the session (client ${pid} ${clientPid() === pid ? "still runs" : "is gone"})`;
	}
	type("hello node");
	keys("Enter");
	return waitFor(/hello node[\s\S]*END-HI/);
});

startSession(newProject("missing"), { OCTOCODE_RUST_TUI_BIN: join(work, "missing-client") });
await scenario("a missing client starts the Node UI with a warning", async () => {
	if (!(await waitFor(idleFooter, 40_000))) return "no start";
	// The startup summary counts the warning that names the missing client.
	return (await waitFor(/\d+ warnings? · \/warnings/, 20_000)) && !clientPid();
});

// The last session's processes outlive the server for a moment: a host still closing its database would write into the
// folder while it is removed, so the run waits for them to end first.
const lastSession = (() => {
	try {
		return paneProcesses().map((row) => Number(row.pid));
	} catch {
		return [];
	}
})();
spawnSync("tmux", ["-L", socket, "kill-server"]);
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
for (const until = Date.now() + 10_000; Date.now() < until && lastSession.some(alive);) await sleep(100);
server.close();
const failed = results.filter((result) => !result.ok).length;
// A failed run keeps its screens (and the session files) for a look.
const keep = failed > 0 || args.includes("--keep") || option("--out") !== undefined;
console.log(`${results.length - failed}/${results.length} passed${keep ? `; screens in ${out}` : ""}`);
if (!keep) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failed ? 1 : 0);
