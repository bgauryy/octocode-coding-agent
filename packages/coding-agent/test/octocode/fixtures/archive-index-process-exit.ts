import { setTimeout as sleep } from "node:timers/promises";
import { syncArchiveIndex } from "../../../src/octocode/history/index/client.ts";

await syncArchiveIndex([]);
// Reuse the now-idle worker: the second request must keep the process alive until it finishes too.
await sleep(10);
await syncArchiveIndex([]);
process.stdout.write("indexed twice\n");
