import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type AgentDb, openDatabase } from "../src/db.ts";
import { AgentDbError, COORDINATION_FILE, type FileKind } from "../src/schema.ts";
import { loadSqlite } from "../src/sqlite.ts";
import { tmp } from "./helpers.ts";

const { DatabaseSync } = loadSqlite();

const open = (file: string, kind: FileKind = COORDINATION_FILE): AgentDb =>
	openDatabase(
		{
			file,
			mirrorFile: `${file}.transcripts`,
			archiveDir: path.join(path.dirname(file), "archive"),
			privateParent: false,
		},
		kind,
	);

const sql = (file: string, statement: string): void => {
	const db = new DatabaseSync(file);
	try {
		db.exec(statement);
	} finally {
		db.close();
	}
};
const stamp = (file: string): number | undefined => {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		return (db.prepare("SELECT min_reader FROM schema_meta").get() as { min_reader: number } | undefined)?.min_reader;
	} finally {
		db.close();
	}
};
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** A closed, current coordination file. */
function fresh(): string {
	const file = path.join(tmp(), "workspaces.db");
	open(file).close();
	return file;
}

/** A closed file at `version` stamped `minReader`, as a newer build would leave it. */
function newer(version: number, minReader: number | undefined): string {
	const file = fresh();
	sql(file, minReader === undefined ? "DROP TABLE schema_meta" : `UPDATE schema_meta SET min_reader=${minReader}`);
	sql(file, `PRAGMA user_version=${version}`);
	return file;
}

describe("the oldest-compatible-reader stamp", () => {
	it("stamps a fresh file with the oldest version that can read it, below its own version", () => {
		expect(COORDINATION_FILE.minReader).toBe(10);
		expect(stamp(fresh())).toBe(10);
	});

	it("opens a newer file stamped compatible without migrating or rewriting it (V1)", () => {
		const file = newer(COORDINATION_FILE.version + 1, COORDINATION_FILE.version - 1);
		const before = hash(file);
		open(file).close();
		expect(hash(file)).toBe(before);
	});

	it("refuses a newer file stamped above this build, naming the stamp and the isolation variables (V2)", () => {
		const file = newer(COORDINATION_FILE.version + 2, COORDINATION_FILE.version + 1);
		const before = hash(file);
		let error: unknown;
		try {
			open(file);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(AgentDbError);
		const message = (error as Error).message;
		expect(message).toContain(`version ${COORDINATION_FILE.version + 2}`);
		expect(message).toMatch(/OCTOCODE_HOME.*OCTOCODE_AGENT_DB/);
		expect(hash(file)).toBe(before);
	});

	it("refuses a newer file without a stamp", () => {
		const file = newer(COORDINATION_FILE.version + 1, undefined);
		expect(() => open(file)).toThrow(/newer than this Octocode's/);
	});

	it("stamps a current file that carries no stamp once", () => {
		const legacy = fresh();
		sql(legacy, "DROP TABLE schema_meta");
		open(legacy).close();
		expect(stamp(legacy)).toBe(10);
	});
});
