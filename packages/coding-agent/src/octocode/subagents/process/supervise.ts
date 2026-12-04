import { spawn } from "node:child_process";
import { adoptTree } from "../../../utils/process-tree.ts";
import { leadsProcessGroup, trackDetachedChildPid, untrackDetachedChildPid } from "../../../utils/shell.ts";
import { killShellGroupsNow, SHELL_GROUPS_FILE_ENV, stopShellGroups } from "../../shared/shell-groups.ts";
import { SETTLED_EXIT_MS } from "../liveness.ts";
import { ChildSupervisor } from "../supervisor/supervisor.ts";
import { subagentProcessEnv } from "./env.ts";
import type { ChildResourceFiles } from "./handoff-files.ts";
import { EXIT_GRACE_MS, SUBAGENT_STOP_GRACE_MS, type SubagentOutcome, USER_STOP_GRACE_MS } from "./outcome.ts";
import { leftBehind } from "./left-behind.ts";
import { type ChildRun, RunPhase } from "./run-phase.ts";
import { reportDir } from "./session.ts";
import { RpcEventSource, rpcCommands } from "./rpc-transport.ts";
import { StderrTail } from "./stderr.ts";
import { ChildShutdown } from "./shutdown.ts";
import { withStartSlot } from "./start-gate.ts";
import { hint } from "./caller-hint.ts";

/** What `runChild` prepared before the spawn: the CLI, the request history, and the files the child reads. */
interface PreparedChild {
	command: string;
	prefix: string[];
	history: { limit: number; requests: number };
	/** The secret the team signs the user's messages with; empty when no file could carry it. */
	nonce: string;
	nonceFile: string | undefined;
	rolePromptFile: string | undefined;
	resources: ChildResourceFiles;
}

/** Spawns the child at its turn of the start gate (`withStartSlot`) and supervises it to its report. */
export function superviseChild(run: ChildRun, prepared: PreparedChild): Promise<SubagentOutcome> {
	return withStartSlot(run.signal, (started) => spawnChild(run, prepared, started));
}

/** `started` gives the start slot back: called when the child is ready, stopped, failed or gone. */
function spawnChild(run: ChildRun, prepared: PreparedChild, started: () => void): Promise<SubagentOutcome> {
	const { args, cwd, profile, identity, signal, onSpawn } = run;
	if (signal?.aborted) return Promise.reject(new Error("Subagent cancelled"));
	const { command, prefix, history, nonce, nonceFile } = prepared;
	const outputDir = identity.scratch ?? reportDir(identity.id);
	const shellGroups = prepared.resources.shellGroupsFile;
	return new Promise<SubagentOutcome>((resolve, reject) => {
		// Detached on POSIX so the child leads a process group: cancelling kills its whole tree (MCP servers, Chrome, bash).
		const child = spawn(command, [...prefix, ...args], {
			cwd,
			env: {
				...subagentProcessEnv(
					profile,
					process.env,
					identity,
					nonceFile,
					prepared.rolePromptFile,
					prepared.resources.skillSnapshotFile,
					prepared.resources.mcpServersFile,
					prepared.resources.parentHeapFile,
				),
				...(shellGroups ? { [SHELL_GROUPS_FILE_ENV]: shellGroups } : {}),
			},
			stdio: ["pipe", "pipe", "pipe"],
			detached: leadsProcessGroup(),
		});
		adoptTree(child.pid);
		// The group dies with this process on a crash or an emergency exit (`killTrackedDetachedChildren`), until it exits.
		const trackedPid = child.pid;
		if (trackedPid)
			trackDetachedChildPid(trackedPid, { graceful: true, afterKill: () => killShellGroupsNow(shellGroups) });
		const phase = new RunPhase();
		const stderr = new StderrTail(outputDir);
		const source = new RpcEventSource();
		const commands = rpcCommands(child.stdin);
		let onExit: (() => void) | undefined;
		const exitEvent = new Promise<void>((resolve) => {
			onExit = resolve;
		});
		/**
		 * A settled child told to leave exits within `SETTLED_EXIT_MS`, or its process tree is stopped and its report
		 * delivered: its own busy deadline (25 minutes or more) is for a child that has not answered.
		 */
		const leave = () => {
			phase.cleanup(
				shutdown.closeInput().then(() => {
					phase.leave(SETTLED_EXIT_MS, () => phase.stop(stopTreeNow));
				}),
			);
		};
		// The supervisor holds the run: its events, budget, report, relay, watchdog and outcome. This is the process transport.
		const supervisor = new ChildSupervisor({
			run,
			commands,
			history,
			outputDir,
			// Without a file the child holds no secret: nothing it sends can carry one.
			nonce: nonceFile ? nonce : "",
			// One stop per run. The run settles only after it: the SIGKILL of a tree that ignored SIGTERM (and of detached
			// helpers like a Chrome the child launched) then happens before the parent can exit, not on a timer lost with it.
			stop: (byUser) => {
				started();
				phase.stop(() => shutdown.stop(byUser ? USER_STOP_GRACE_MS : SUBAGENT_STOP_GRACE_MS));
			},
			leave,
			prompted: () => phase.prompted(),
		});
		const shutdown = new ChildShutdown({
			pid: child.pid,
			closeInput: commands.closeInput,
			abort: () => supervisor.state.running && commands.abort(),
			settled: () => supervisor.state.settledSeen,
			settledEvent: supervisor.settledEvent,
			exitEvent,
		});
		const stopTreeNow = () => shutdown.stopTree(SUBAGENT_STOP_GRACE_MS);
		supervisor.start();
		source.subscribe((event) => {
			if (event.type === "rpc_ready") started();
		});
		supervisor.listen(source);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			if (supervisor.streamFailure) return;
			supervisor.touch();
			const failure = source.write(chunk);
			if (failure) supervisor.fail(failure);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr.write(chunk));
		// The run settles once, from `close` (stdio drained) or, when a grandchild that left the process group keeps the
		// pipes open, from `exit` plus a short grace: the tool call must return and its slot be freed either way.
		const finish = (): boolean => {
			if (!phase.conclude()) return false;
			supervisor.teardown();
			return true;
		};
		child.on("error", (error) => {
			started();
			supervisor.markGone();
			hint(run.exited);
			supervisor.changed();
			stderr.close();
			if (finish()) reject(error);
		});
		child.on("exit", (code, exitSignal) => {
			started();
			onExit?.();
			supervisor.markGone();
			hint(run.exited);
			supervisor.changed();
			// A dialog of a child that is gone has nobody to answer: close it in the parent's UI.
			supervisor.relay.cancelAll();
			if (phase.concluded) return;
			supervisor.watchdog.stop();
			// What the child left in its own process group (an MCP server, a dev server, a Chrome) dies with the run, and
			// before the run settles: the caller removes the child's worktree next, and a holder must not outlive that.
			// Judged with one asynchronous `ps`: an exit never waits for it on the thread that draws the screen. The run
			// settles only after this cleanup, which may end after the run concluded: the stop then starts on its own.
			phase.cleanup(
				Promise.all([leftBehind(child.pid), shutdown.hasDescendants()]).then(([left, retained]) => {
					if (!left && !retained) return undefined;
					phase.stop(stopTreeNow);
					return phase.stopping ?? stopTreeNow();
				}),
			);
			// So do the bash commands it ran in groups of their own, which a child that crashed could not stop itself.
			phase.cleanup(stopShellGroups(shellGroups));
			phase.exited(EXIT_GRACE_MS, () => settle(code, exitSignal));
		});
		child.on("close", (code, exitSignal) => settle(code, exitSignal));
		const settle = (code: number | null, exitSignal: NodeJS.Signals | null) => {
			const pending = phase.pending();
			if (!finish()) {
				// Settled earlier by a spawn `error`: once the exit cleanup ends, the exit hook must not signal a reused pid.
				if (trackedPid) void Promise.resolve(pending).then(() => untrackDetachedChildPid(trackedPid));
				return;
			}
			if (pending) void pending.then(() => conclude(code, exitSignal));
			else conclude(code, exitSignal);
		};
		const conclude = (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
			// A child stopped after it settled and delivered its report did not fail by leaving late.
			const code = phase.leftLate && supervisor.report.hasReport ? 0 : exitCode;
			// Until here the exit hook also reaches what the child left in its group.
			if (trackedPid) untrackDetachedChildPid(trackedPid);
			for (const stream of [child.stdout, child.stderr]) stream.destroy();
			source.flush();
			stderr.close();
			const end = supervisor.conclude(code, exitSignal, stderr);
			if ("reject" in end) reject(end.reject);
			else resolve(end.resolve);
		};
		// Attach only after the stop's dependencies exist, then catch cancellation during setup or before attachment.
		supervisor.attachSignal();
		// Install cleanup before invoking a callback that can fail (for example, recording worktree ownership).
		try {
			if (child.pid !== undefined) onSpawn?.(child.pid);
		} catch (error) {
			supervisor.fail(error instanceof Error ? error : new Error(String(error)));
		}
		// A wait ended by an abort sends nothing: the stop ends the child. A child waiting there is not stalled (`hold`).
		supervisor.sendTask();
	});
}
