import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, it } from "node:test";
import { decodePastedControlKeys } from "../src/paste-control-keys.ts";
import {
	detectMultiplexer,
	hasTmuxSession,
	paneTarget,
	primeTmuxCaches,
	resetMultiplexerCache,
	tmuxClientTermFeatures,
	tmuxClientTerminalNames,
	tmuxExec,
	tmuxGlobalOption,
	tmuxPaneAllowsPassthrough,
	wrapTmuxPassthrough,
} from "../src/multiplexer.ts";
import { type FakeTmux, type FakeTmuxReplies, installFakeTmux } from "./helpers/fake-tmux.ts";
import { killPrivateTmuxServer } from "./helpers/real-tmux.ts";

const TMUX_ENV = { TMUX: "/tmp/tmux-1/default,1,0", TMUX_PANE: "%3" };
let fake: FakeTmux | undefined;

function withFake(replies: FakeTmuxReplies): FakeTmux {
	fake = installFakeTmux(replies);
	return fake;
}

beforeEach(() => resetMultiplexerCache());
afterEach(() => {
	fake?.restore();
	fake = undefined;
});

describe("detectMultiplexer", () => {
	it("prefers session markers over TERM", () => {
		assert.equal(detectMultiplexer({ TMUX: "x", TERM: "screen" }), "tmux");
		assert.equal(detectMultiplexer({ STY: "1.pts", TERM: "tmux-256color" }), "screen");
		assert.equal(detectMultiplexer({ ZELLIJ: "0", TERM: "xterm" }), "zellij");
	});

	it("falls back to the TERM prefix", () => {
		assert.equal(detectMultiplexer({ TERM: "tmux-256color" }), "tmux");
		assert.equal(detectMultiplexer({ TERM: "Screen.xterm-256color" }), "screen");
		assert.equal(detectMultiplexer({ TERM: "xterm-256color" }), null);
		assert.equal(detectMultiplexer({}), null);
	});

	it("counts only TMUX as a tmux session", () => {
		assert.equal(hasTmuxSession({ TMUX: "/tmp/x,1,0" }), true);
		assert.equal(hasTmuxSession({ TERM: "tmux-256color" }), false);
		assert.equal(hasTmuxSession({ TMUX: "" }), false);
	});
});

describe("wrapTmuxPassthrough", () => {
	it("doubles every ESC inside the DCS envelope", () => {
		assert.equal(wrapTmuxPassthrough("\x1b]9;hi\x07"), "\x1bPtmux;\x1b\x1b]9;hi\x07\x1b\\");
		assert.equal(wrapTmuxPassthrough("\x1b_Ga\x1b\\"), "\x1bPtmux;\x1b\x1b_Ga\x1b\x1b\\\x1b\\");
	});
});

const settle = (env: NodeJS.ProcessEnv = TMUX_ENV) => primeTmuxCaches(env);

describe("tmux queries through a fake tmux", () => {
	it("never blocks: a cold read answers the fallback and asks tmux in the background", async () => {
		withFake({
			clientTermtype: "kitty(0.35.2)",
			clientTermname: "xterm-kitty",
			allowPassthrough: "on",
			termfeatures: "RGB",
		});
		assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), []);
		assert.equal(tmuxPaneAllowsPassthrough(TMUX_ENV), false);
		assert.deepEqual(tmuxClientTermFeatures(TMUX_ENV), []);
		await settle();
		assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), ["kitty", "xterm-kitty"]);
		assert.equal(tmuxPaneAllowsPassthrough(TMUX_ENV), true);
		assert.deepEqual(tmuxClientTermFeatures(TMUX_ENV), ["RGB"]);
	});

	it("drops an answer whose query was in flight when the cache was reset", async () => {
		withFake({
			allowPassthrough: "on",
			clientTermtype: "kitty(1)",
			clientTermname: "xterm-kitty",
			termfeatures: "RGB",
		});
		tmuxPaneAllowsPassthrough(TMUX_ENV);
		tmuxClientTerminalNames(TMUX_ENV);
		tmuxClientTermFeatures(TMUX_ENV);
		resetMultiplexerCache();
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.equal(fake?.calls().length, 3, "the three queries ran");
		assert.equal(tmuxPaneAllowsPassthrough(TMUX_ENV), false, "the stale answer was not cached");
		assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), []);
		assert.deepEqual(tmuxClientTermFeatures(TMUX_ENV), []);
	});

	it("does not spawn tmux synchronously", () => {
		withFake({ clientTermtype: "kitty(0.35.2)", clientTermname: "xterm-kitty" });
		tmuxClientTerminalNames(TMUX_ENV);
		assert.equal(fake?.calls().length, 0, "the query has not run by the time the call returns");
	});

	it("reads the client terminal names, best first", async () => {
		withFake({ clientTermtype: "kitty(0.35.2)", clientTermname: "xterm-kitty" });
		await settle();
		assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), ["kitty", "xterm-kitty"]);
		assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), ["kitty", "xterm-kitty"]);
		assert.equal(
			fake?.calls().filter((call) => call.startsWith("display-message")).length,
			2,
			"names and features, once each",
		);
	});

	it("believes an answer with no client attached for half a minute, then asks again", async () => {
		const now = Date.now;
		let at = now();
		Date.now = () => at;
		try {
			const detached = installFakeTmux({ clientTermtype: "", clientTermname: "" });
			try {
				await settle();
				assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), []);
				assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), []);
				assert.equal(detached.calls().length, 3, "a detached session does not ask for every notification");
			} finally {
				detached.restore();
			}
			withFake({ clientTermtype: "ghostty 1.3.1", clientTermname: "xterm-ghostty" });
			at += 29_000;
			assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), []);
			// A terminal that attached meanwhile is found once the answer is old.
			at += 2_000;
			assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), []);
			await settle();
			assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), ["ghostty", "xterm-ghostty"]);
		} finally {
			Date.now = now;
		}
	});

	it("handles XTVERSION names with a space and a missing name", async () => {
		withFake({ clientTermtype: "WezTerm 20240203", clientTermname: "" });
		await settle();
		assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), ["wezterm"]);
	});

	it("returns an empty list when tmux fails or is absent", async () => {
		withFake({ fail: ["client", "features"] });
		await settle();
		assert.deepEqual(tmuxClientTerminalNames(TMUX_ENV), []);
		assert.deepEqual(tmuxClientTermFeatures(TMUX_ENV), []);
		const original = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			resetMultiplexerCache();
			await settle();
			assert.deepEqual(tmuxClientTermFeatures(TMUX_ENV), []);
			assert.equal(tmuxPaneAllowsPassthrough(TMUX_ENV), false);
		} finally {
			process.env.PATH = original;
		}
	});

	it("splits the client term features on commas", async () => {
		withFake({ termfeatures: "256,hyperlinks, RGB" });
		await settle();
		assert.deepEqual(tmuxClientTermFeatures(TMUX_ENV), ["256", "hyperlinks", "RGB"]);
	});

	it("allows passthrough for on and all, and when tmux has no such option", async () => {
		for (const [value, allowed] of [
			["on", true],
			["all", true],
			["off", false],
			[undefined, true],
		] as const) {
			resetMultiplexerCache();
			const f = installFakeTmux({ allowPassthrough: value });
			try {
				await settle();
				assert.equal(tmuxPaneAllowsPassthrough(TMUX_ENV), allowed, `allow-passthrough ${value}`);
				assert.ok(f.calls().some((call) => /show-options .*-t %3 allow-passthrough/.test(call)));
			} finally {
				f.restore();
			}
		}
	});

	it("treats a failing show-options as not allowed", async () => {
		withFake({ fail: ["passthrough"] });
		await settle();
		assert.equal(tmuxPaneAllowsPassthrough(TMUX_ENV), false);
	});

	it("names the pane from TMUX_PANE alone, and leaves the command untargeted without one", async () => {
		assert.equal(paneTarget(TMUX_ENV), "%3");
		assert.equal(paneTarget({ TMUX: TMUX_ENV.TMUX }), undefined);
		assert.equal(paneTarget({ ...TMUX_ENV, TMUX_PANE: "" }), undefined);
		for (const env of [{ TMUX: TMUX_ENV.TMUX }, { ...TMUX_ENV, TMUX_PANE: "" }]) {
			resetMultiplexerCache();
			const f = installFakeTmux({ allowPassthrough: "on" });
			try {
				await settle(env);
				const show = f.calls().find((call) => call.startsWith("show-options")) ?? "";
				assert.doesNotMatch(show, /-t /);
			} finally {
				f.restore();
			}
		}
	});

	it("caches per TMUX and TMUX_PANE", async () => {
		withFake({ allowPassthrough: "on" });
		await settle();
		tmuxPaneAllowsPassthrough(TMUX_ENV);
		await settle({ ...TMUX_ENV, TMUX_PANE: "%4" });
		assert.equal(fake?.calls().filter((call) => call.startsWith("show-options")).length, 2);
	});
});

describe("shared asynchronous tmux spawn", () => {
	it("reads a global option through `show -gv`, trimmed", async () => {
		withFake({ extendedKeys: "always" });
		assert.equal(await tmuxGlobalOption("extended-keys", TMUX_ENV), "always");
		assert.deepEqual(fake?.calls(), ["show -gv extended-keys"]);
	});

	it("answers undefined, never a rejection, when tmux fails or is absent", async () => {
		withFake({ fail: ["extendedKeys"] });
		assert.equal(await tmuxGlobalOption("extended-keys", TMUX_ENV), undefined);
		const original = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			assert.equal(await tmuxGlobalOption("extended-keys", TMUX_ENV), undefined);
		} finally {
			process.env.PATH = original;
		}
	});

	it("rejects with `tmux failed:` and honours the abort signal", async () => {
		withFake({ fail: ["extendedKeys"] });
		await assert.rejects(tmuxExec(["show", "-gv", "x"]), /^Error: tmux failed: /);
		const controller = new AbortController();
		controller.abort(new Error("stop"));
		await assert.rejects(tmuxExec(["show", "-gv", "x"], { signal: controller.signal }), /stop/);
	});
});

describe("decodePastedControlKeys", () => {
	it("decodes the csi-u and xterm forms of Ctrl+letter", () => {
		assert.equal(decodePastedControlKeys("a\x1b[106;5ub"), "a\nb");
		assert.equal(decodePastedControlKeys("a\x1b[27;5;106~b"), "a\nb");
		assert.equal(decodePastedControlKeys("\x1b[27;5;74~\x1b[74;5u"), "\n\n");
		assert.equal(decodePastedControlKeys("\x1b[27;5;105~"), "\t");
	});

	it("leaves other sequences and plain text alone", () => {
		for (const text of ["plain", "\x1b[27;2;106~", "\x1b[106;2u", "\x1b[27;5;300~", "\x1b[1;5C"]) {
			assert.equal(decodePastedControlKeys(text), text);
		}
	});
});

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

describe("real tmux", { skip: !hasTmux && "tmux is not installed" }, () => {
	const socket = `octocode-test-${process.pid}`;
	const tmux = (...args: string[]) =>
		spawnSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });

	afterEach(() => killPrivateTmuxServer(socket));

	it("reports the pane allow-passthrough option", async () => {
		const started = tmux("new-session", "-d", "-s", "t", "-P", "-F", "#{pane_id} #{socket_path} #{pid}", "sleep 30");
		assert.equal(started.status, 0, started.stderr);
		const [pane, socketPath, pid] = started.stdout.trim().split(" ");
		const env = { TMUX: `${socketPath},${pid},0`, TMUX_PANE: pane };
		await primeTmuxCaches(env);
		assert.equal(tmuxPaneAllowsPassthrough(env), false, "off by default");
		tmux("set-option", "-p", "-t", pane, "allow-passthrough", "on");
		resetMultiplexerCache();
		await primeTmuxCaches(env);
		assert.equal(tmuxPaneAllowsPassthrough(env), true);
	});
});
