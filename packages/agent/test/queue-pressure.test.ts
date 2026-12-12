import { it } from "vitest";
import { verifyPendingQueue } from "./queue-pressure-cases.ts";

it("preserves grouped delivery and queue edits under large restored backlogs", verifyPendingQueue);
