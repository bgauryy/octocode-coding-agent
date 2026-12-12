import { parentPort, workerData } from "node:worker_threads";
import { beginImmediate, isBusy, loadSqlite, setBusyTimeout, threadBusyMs } from "../../src/sqlite.ts";

const { DatabaseSync } = loadSqlite();
const owner = new DatabaseSync(workerData.file);
const contender = new DatabaseSync(workerData.file);
try {
	owner.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS probe (n INTEGER)");
	contender.exec("PRAGMA journal_mode=WAL");
	const configured = threadBusyMs(50);
	setBusyTimeout(contender, configured);
	owner.exec("BEGIN IMMEDIATE");
	const start = performance.now();
	let busy = false;
	try { beginImmediate(contender); } catch (error) { busy = isBusy(error); }
	parentPort!.postMessage({ configured, busy, waited: performance.now() - start });
} finally {
	if (owner.isTransaction) owner.exec("ROLLBACK");
	contender.close();
	owner.close();
}
