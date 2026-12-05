import assert from "node:assert";
import { afterEach, describe, it, mock } from "node:test";
import { animationClock } from "@octocodeai/octocode-common/terminal-colors";
import { TITLE_FRAME_MS, TitlePainter } from "../src/terminal/title-painter.ts";

describe("busy title animation", () => {
	afterEach(() => {
		animationClock.setReducedMotion(false);
		mock.timers.reset();
	});

	it("is decoration: reduced motion holds its first frame", () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
		animationClock.setReducedMotion(true);
		const titles: string[] = [];
		const painter = new TitlePainter(
			{
				state: () => "thinking",
				target: () => ({ cwd: "/r", setTitle: (text) => titles.push(text) }),
				description: () => undefined,
				agents: () => 0,
			},
			{ full: (_state, _d, _c, _a, frame) => `frame ${frame}`, plain: () => "plain" },
			() => true,
		);
		painter.paint();
		mock.timers.tick(TITLE_FRAME_MS * 3);
		assert.deepEqual(titles, ["frame 0"]);
		painter.stop();
	});
});
