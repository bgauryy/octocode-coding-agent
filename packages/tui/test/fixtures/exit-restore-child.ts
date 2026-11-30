// Child process for terminal-exit-restore.test.ts: starts a fullscreen TUI on the real process terminal, then
// leaves by the path named in argv[2]. stdout is a pipe, so the test reads the escape sequences it was sent.
import * as fs from "node:fs";
import { ProcessTerminal } from "../../src/terminal.ts";
import { registerExitRestore } from "../../src/terminal/exit-restore.ts";
import { TuiAltScreen } from "../../src/tui-alt-screen.ts";
import { TuiMainScreen } from "../../src/tui-main-screen.ts";

const how = process.argv[2];
const terminal = new ProcessTerminal();
const tui = process.argv[3] === "main" ? new TuiMainScreen(terminal) : new TuiAltScreen(terminal);
tui.addChild({ render: () => ["hello"], invalidate() {} });
tui.start();
tui.renderNow();

/** Kept in step with `MID_FRAME` in terminal-exit-restore.test.ts. */
const MID_FRAME = "\x1b[?2026h\x1b[1;31m\x1b]8;;https://example.com\x1b\\link\x1b]0;unterminated title";

setTimeout(() => {
	if (how === "exit") process.exit(0);
	if (how === "status-exit") {
		terminal.setProgramStatus({ state: "working", app: "octocode" });
		process.exit(0);
	}
	if (how === "stop-then-exit") {
		tui.stop({ preserveScreen: true });
		process.exit(0);
	}
	if (how === "title-after-stop") {
		terminal.setTitle("before stop");
		tui.stop({ preserveScreen: true });
		terminal.setTitle("late title");
		process.exit(0);
	}
	if (how === "dead-terminal") {
		// A restore write to a terminal that hung up, then a later exit listener (one that stops child processes).
		registerExitRestore(() => {
			throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
		});
		process.on("exit", () => fs.writeSync(1, "later exit listener ran\n"));
		process.exit(0);
	}
	if (how === "mid-frame") {
		// A frame cut off mid-write: synchronized output begun, a style and a hyperlink open, a title string unterminated.
		fs.writeSync(1, MID_FRAME);
		process.exit(0);
	}
	if (how === "throw") throw new Error("boom");
	throw new Error(`unknown exit path ${how}`);
}, 100);
