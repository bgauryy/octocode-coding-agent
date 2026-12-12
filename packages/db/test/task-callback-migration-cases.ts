import assert from "node:assert/strict";
import path from "node:path";
import { openDatabase } from "../src/db.ts";
import { loadSqlite } from "../src/sqlite.ts";
import { TASK_AUDITS } from "../src/schema-task-audits.ts";
import { tasks, workspaces } from "../src/api.ts";

export function verifyTaskCallbackMigration(dir: string) {
	const file = path.join(dir, "migration.db");
	const open = () =>
		openDatabase({
			file,
			mirrorFile: `${file}.transcripts`,
			archiveDir: path.join(dir, "archive"),
			privateParent: false,
		});
	let agent = open();
	try {
		workspaces.register(agent.db, { id: "repo", root: dir, name: "repo", binding: dir });
		tasks.insertTask(agent.db, {
			repo: "repo",
			seq: 1,
			owner: { sessionId: "lead" },
			goal: "Existing task",
			reason: "Keep it",
			state: "todo",
			assignee: null,
			at: 1,
		});
	} finally {
		agent.close();
	}
	const { DatabaseSync } = loadSqlite();
	const old = new DatabaseSync(file);
	try {
		old.exec(
			"DROP TRIGGER backlog_tasks_audit_insert; DROP TRIGGER backlog_tasks_audit_update; DROP TRIGGER backlog_tasks_audit_delete; ALTER TABLE backlog_tasks DROP COLUMN callbacks;",
		);
		old.exec(
			TASK_AUDITS.replaceAll(", 'callbacks', json(NEW.callbacks)", "").replaceAll(
				", 'callbacks', json(OLD.callbacks)",
				"",
			),
		);
	} finally {
		old.close();
	}
	agent = open();
	try {
		const row = tasks.taskBySeq(agent.db, "repo", 1)!;
		assert.equal(row.goal, "Existing task");
		assert.equal(row.callbacks, null);
		const callbacks = JSON.stringify({ before: [{ prompt: "Read" }], after: [] });
		assert(
			tasks.updateTask(
				agent.db,
				row.id,
				{
					goal: row.goal,
					reason: row.reason,
					result: "",
					state: "ongoing",
					assignee: "lead",
					at: 2,
					doneAt: null,
					callbacks,
				},
				row.version,
			),
		);
		const audit = agent.db
			.prepare("SELECT after_value FROM backlog_audits WHERE entity = 'backlog_tasks' ORDER BY id DESC LIMIT 1")
			.get() as { after_value: string };
		assert.deepEqual(JSON.parse(audit.after_value).callbacks, JSON.parse(callbacks));
		return { existingRows: true, additiveUpgrade: true, callbackAudit: true };
	} finally {
		agent.close();
	}
}
