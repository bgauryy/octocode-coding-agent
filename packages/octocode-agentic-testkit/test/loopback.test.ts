import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { loopback } from "../src/loopback.ts";

function fixture() {
	const server = createServer();
	const bind = vi.spyOn(server, "listen").mockImplementation(() => server);
	const address = { address: "127.0.0.1", family: "IPv4", port: 4321 };
	vi.spyOn(server, "address").mockReturnValue(address);
	let bound = false;
	vi.spyOn(server, "listening", "get").mockImplementation(() => bound);
	const ready = () => {
		bound = true;
		server.emit("listening");
	};
	const stop = vi.spyOn(server, "close").mockImplementation((callback) => {
		bound = false;
		callback?.();
		return server;
	});
	return { server, bind, ready, stop, http: loopback(server, "/mcp") };
}

describe("loopback servers", () => {
	it("rejects every waiter on a denied bind, detaches listeners and accepts one retry", async () => {
		const { server, bind, ready, stop, http } = fixture();
		const original = server.listeners("listening");
		const failed = Promise.allSettled(Array.from({ length: 100 }, () => http.listen()));
		const denied = Object.assign(new Error("address unavailable"), { code: "EADDRINUSE" });
		server.emit("error", denied);
		expect((await failed).every((result) => result.status === "rejected" && result.reason === denied)).toBe(true);
		expect(bind).toHaveBeenCalledTimes(1);
		expect(server.listenerCount("error")).toBe(0);
		expect(server.listeners("listening")).toEqual(original);
		const retry = http.listen();
		const sibling = http.listen();
		ready();
		expect(await Promise.all([retry, sibling, http.listen()])).toEqual(Array(3).fill("http://127.0.0.1:4321/mcp"));
		expect(bind).toHaveBeenCalledTimes(2);
		await Promise.all([http.close(), http.close()]);
		expect(stop).toHaveBeenCalledTimes(1);
		await expect(http.listen()).rejects.toThrow("closed");
	});

	it("waits for an in-flight bind and closes the late listener", async () => {
		const { http, ready, stop, server } = fixture();
		const started = http.listen();
		const closed = http.close();
		ready();
		await expect(started).rejects.toThrow("closed during startup");
		await closed;
		expect(stop).toHaveBeenCalledTimes(1);
		expect(server.listening).toBe(false);
	});

	it("settles shutdown even if a pending bind fails", async () => {
		const { http, server, stop } = fixture();
		const started = http.listen();
		const closed = http.close();
		server.emit("error", new Error("bind failed"));
		await expect(started).rejects.toThrow("bind failed");
		await closed;
		expect(stop).not.toHaveBeenCalled();
	});
});
