// Preloaded into the agent process (NODE_OPTIONS=--import): cross midnight without simulating a day of inactivity.
import { existsSync } from "node:fs";

const flag = process.env.TESTKIT_ROLLOVER_FLAG;
const Real = Date;
// Start two minutes before local midnight, enough for the entire scenario timeout. Advancing the
// calendar by a full 24h also trips the five-minute idle monitor when a tick lands before T1 settles.
const base = Number(process.env.TESTKIT_MIDNIGHT) - 120_000 - Real.now();
const offset = () => (flag && Number.isFinite(base) ? base + (existsSync(flag) ? 120_000 : 0) : 0);
globalThis.Date = class extends Real {
	constructor(...args) {
		if (args.length === 0) super(Real.now() + offset());
		else super(...args);
	}
	static now() {
		return Real.now() + offset();
	}
};
