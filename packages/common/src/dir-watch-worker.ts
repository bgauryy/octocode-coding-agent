/**
 * The directory watchers' thread (`dir-watch.ts` starts it): closing a native watcher on macOS blocks its thread until the
 * FSEvents daemon answers (a starved daemon: up to seconds each), so no watcher is opened or closed on a thread that serves
 * a user. From source this file is started as it is; the Node bundle ships it built on its own as `dir-watch-worker.js`
 * beside the bundle (`scripts/build/build-coding-agent.mjs`).
 */
import { parentPort } from "node:worker_threads";
import { serveDirWatch } from "./dir-watch-serve.ts";

const port = parentPort;
if (port)
	port.on(
		"message",
		serveDirWatch((message) => port.postMessage(message)),
	);
