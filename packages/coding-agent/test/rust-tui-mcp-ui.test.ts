import { hostUi } from "../../mcp/src/host.ts";
import { describe, expect, it } from "vitest";

describe("the Rust path serves the /mcp manager's view port", () => {
	it("installs the MCP ui port when the client features bind", async () => {
		await import("../src/modes/rust-tui/bind.ts");
		expect(typeof hostUi().runInView).toBe("function");
		expect(typeof hostUi().page).toBe("function");
	});
});
