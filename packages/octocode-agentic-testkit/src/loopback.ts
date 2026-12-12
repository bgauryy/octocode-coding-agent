import { once } from "node:events";
import type { Server } from "node:http";

/** Share a single bind across clients, including when several clients start before the first listening event. */
export function loopback(server: Server, path = "") {
	let opening: Promise<string> | undefined;
	let closing: Promise<void> | undefined;

	async function open(): Promise<string> {
		await once(server.listen(0, "127.0.0.1"), "listening");
		if (closing) throw new Error("Server closed during startup");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing loopback address");
		return `http://127.0.0.1:${address.port}${path}`;
	}

	function listen(): Promise<string> {
		if (closing) return Promise.reject(new Error("Server closed"));
		return (opening ??= open().catch((error: unknown) => {
			opening = undefined;
			throw error;
		}));
	}

	async function stop(): Promise<void> {
		// An asynchronous bind failure belongs to the listen callers. Shutdown still has to settle.
		await opening?.catch(() => undefined);
		if (!server.listening) return;
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
			server.closeAllConnections();
		});
	}

	return { listen, close: () => (closing ??= stop()) };
}
