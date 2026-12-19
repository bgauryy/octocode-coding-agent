#!/usr/bin/env node
// Startup baseline: exec → first frame, exec → typeable, exec → host bound, and RSS of each process, in a real
// terminal (a private tmux server), with a cold and a warm Node compile cache.
//
//   node scripts/bench/startup.mjs [--runs 5] [--cli packages/coding-agent/dist/bundle/cli.js] [--keep]
//
// The Rust client writes `startup.firstFrame` and `startup.hostBound` to its debug log (OCTOCODE_TUI_DEBUG_LOG); each
// line starts with a unix ms stamp, so the bench reads exec → mark from those stamps. `exec` is the moment before the
// bench asks tmux to start the process (tmux's own start, ~10 ms, is inside every number). Typeable is the moment a
// character sent to the pane shows in the editor. The run uses an isolated HOME and prints the machine load.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: {
		runs: { type: "string", default: "5" },
		cli: { type: "string", default: "packages/coding-agent/dist/bundle/cli.js" },
		bin: { type: "string" },
		keep: { type: "boolean", default: false },
	},
});
const runs = Number(values.runs);
const cli = resolve(values.cli);
const nativeBin = values.bin ? resolve(values.bin) : null;
const socket = `octocode-startup-bench-${process.pid}`;
const root = mkdtempSync(join(tmpdir(), "octocode-startup-bench-"));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const tmux = (...args) => spawnSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
const run = (command, args) => spawnSync(command, args, { encoding: "utf8" }).stdout ?? "";

function processes(rootPid) {
	const rows = run("ps", ["-A", "-o", "pid=,ppid=,rss=,comm="])
		.split("\n")
		.map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
		.filter(Boolean)
		.map(([, pid, ppid, rss, comm]) => ({ pid: +pid, ppid: +ppid, rssMb: +rss / 1024, name: comm.split("/").pop() }));
	const keep = new Set([rootPid]);
	for (let grew = true; grew;) {
		grew = false;
		for (const row of rows) {
			if (keep.has(row.ppid) && !keep.has(row.pid)) {
				keep.add(row.pid);
				grew = true;
			}
		}
	}
	return rows.filter((row) => keep.has(row.pid) && row.pid !== rootPid);
}

function marks(logFile) {
	if (!existsSync(logFile)) return {};
	const out = {};
	for (const line of readFileSync(logFile, "utf8").split("\n")) {
		const [at, kind] = line.split(" ");
		if (kind === "startup.firstFrame" || kind === "startup.hostBound" || kind === "startup.nodeSpawned") {
			out[kind] = Number(at);
		}
	}
	return out;
}

async function once(label, cacheDir) {
	const home = join(root, `home-${label}`);
	const work = join(root, `work-${label}`);
	const logFile = join(root, `${label}.log`);
	mkdirSync(home, { recursive: true });
	mkdirSync(work, { recursive: true });
	const env = [
		`HOME=${home}`,
		`OCTOCODE_HOME=${join(home, ".octocode")}`,
		`OCTOCODE_TUI_DEBUG_LOG=${logFile}`,
		`NODE_COMPILE_CACHE=${cacheDir}`,
		"TERM=xterm-256color",
		"LANG=en_US.UTF-8",
	];
	const t0 = Date.now();
	const launchCmd = nativeBin ? `OCTOCODE_CLI=${cli} ${nativeBin} --trust` : `node ${cli} --trust`;
	tmux(
		"new-session",
		"-d",
		"-s",
		"b",
		"-x",
		"120",
		"-y",
		"40",
		"-c",
		work,
		`env -i PATH=${process.env.PATH} ${env.join(" ")} ${launchCmd}; echo exit=$?; sleep 60`,
	);
	const pane = Number(tmux("display-message", "-p", "-t", "b", "#{pane_pid}").stdout.trim());
	const result = { firstFrameMs: null, hostBoundMs: null, typeableMs: null };
	let sent = 0;
	const marker = "q";
	while (Date.now() - t0 < 45_000) {
		const found = marks(logFile);
		if (found["startup.firstFrame"]) result.firstFrameMs = found["startup.firstFrame"] - t0;
		if (found["startup.hostBound"]) result.hostBoundMs = found["startup.hostBound"] - t0;
		// A key sent before the host is bound may be dropped, so the probe is one key per poll until it shows.
		if (result.firstFrameMs !== null && result.typeableMs === null) {
			tmux("send-keys", "-t", "b", "-l", marker[sent % marker.length]);
			sent += 1;
		}
		if (result.typeableMs === null && sent > 0 && tmux("capture-pane", "-p", "-t", "b").stdout.includes(marker)) {
			result.typeableMs = Date.now() - t0;
		}
		if (result.typeableMs !== null && (result.hostBoundMs !== null || !found["startup.nodeSpawned"])) break;
		await sleep(40);
	}
	if (result.typeableMs === null) result.screen = tmux("capture-pane", "-p", "-t", "b").stdout.slice(-600);
	await sleep(1500);
	result.rss = processes(pane).map(({ name, rssMb }) => ({ name, rssMb: Math.round(rssMb) }));
	tmux("kill-server");
	return result;
}

const median = (xs) => {
	const ok = xs.filter((x) => x !== null).sort((a, b) => a - b);
	return ok.length ? ok[Math.floor(ok.length / 2)] : null;
};

console.log(
	`load average (1/5/15 min): ${loadavg()
		.map((x) => x.toFixed(1))
		.join(" / ")} · ${runs} runs each`,
);
const table = [];
try {
	const warmDir = join(root, "cache-warm");
	await once("fill", warmDir);
	for (const [name, fresh] of [
		["cold", true],
		["warm", false],
	]) {
		const rows = [];
		for (let i = 0; i < runs; i += 1)
			rows.push(await once(`${name}${i}`, fresh ? join(root, `cache-cold-${i}`) : warmDir));
		const rss = (needle) =>
			median(rows.map((r) => r.rss.filter((p) => p.name.includes(needle)).reduce((a, p) => a + p.rssMb, 0) || null));
		table.push({
			cache: name,
			"exec→first frame ms": median(rows.map((r) => r.firstFrameMs)),
			"exec→host bound ms": median(rows.map((r) => r.hostBoundMs)),
			"exec→typeable ms": median(rows.map((r) => r.typeableMs)),
			"agent (Node) RSS MB": rss("agent-main"),
			"octocode-tui RSS MB": rss("octocode-tui"),
			failed: rows.filter((r) => r.typeableMs === null).length,
		});
		if (rows.some((r) => r.typeableMs === null))
			console.log(`${name}: a run never became typeable:\n${rows.find((r) => r.typeableMs === null).screen}`);
		console.log(`${name} runs:`, JSON.stringify(rows.map(({ screen, ...r }) => r)));
	}
	console.table(table);
} finally {
	tmux("kill-server");
	if (!values.keep) rmSync(root, { recursive: true, force: true });
	else console.log(`kept ${root}`);
}
