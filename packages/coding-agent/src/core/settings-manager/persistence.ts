import { retentionProblems } from "../../storage/retention.ts";
import { limitsProblems } from "../limits.ts";
import { stripBom } from "@octocodeai/octocode-common/text";
import type { Settings } from "../settings-schema.ts";
import { globalOnlyKeysIn } from "./global-only.ts";
import { describeIgnoredKeys, ignoredSettingsKeys } from "./ignored-keys.ts";
import { settingsObject } from "./load.ts";
import { effectiveSettings } from "./merge.ts";
import type { SettingsState } from "./state.ts";
import { type SettingsScope, toSettingsError } from "./storage.ts";
import { settingsWritesDeferred } from "./storage-deferred.ts";

/** The one warning for the global-only keys a project settings file sets, or none. */
function globalOnlyWarning(keys: readonly string[]): string[] {
	if (keys.length === 0) return [];
	const names = keys.map((key) => `"${key}"`);
	if (names.length === 1)
		return [`Setting ${names[0]} is global only; a project settings file cannot set it, so it does nothing.`];
	const list = `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
	return [`Settings ${list} are global only; a project settings file cannot set them, so they do nothing.`];
}

/** The warning for a project file's `subagents.maxCost`: the global file's copy converts on load, a project's cannot. */
const MOVED_MAX_COST_KEY =
	'Setting "subagents.maxCost" is ignored: it is now "limits.cost.max", which a project settings file cannot set. Remove the key and set "limits.cost.max" in the global settings file.';

/**
 * Writes settings changes back to storage. Tracks which fields changed during the session, so a write merges only
 * those fields into the file's current content, and serializes writes through one queue.
 */
export class SettingsPersistence {
	private readonly state: SettingsState;
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private modifiedProjectNestedFields = new Map<keyof Settings, Set<string>>(); // Track project nested field modifications
	/** When each dirty key (`field`, `field\0nested`) was last marked, per scope: a flush clears only keys not marked since. */
	private readonly marks = { global: new Map<string, number>(), project: new Map<string, number>() };
	private markCount = 0;
	private writeQueue: Promise<void> = Promise.resolve();

	constructor(state: SettingsState) {
		this.state = state;
	}

	/** Settles after every write queued so far. */
	get pendingWrites(): Promise<void> {
		return this.writeQueue;
	}

	/** Mark a global field as modified during this session */
	markModified(field: keyof Settings, nestedKey?: string): void {
		this.stamp("global", field, nestedKey);
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) {
				this.modifiedNestedFields.set(field, new Set());
			}
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}

	markProjectModified(field: keyof Settings, nestedKey?: string): void {
		this.stamp("project", field, nestedKey);
		this.modifiedProjectFields.add(field);
		if (nestedKey) {
			if (!this.modifiedProjectNestedFields.has(field)) {
				this.modifiedProjectNestedFields.set(field, new Set());
			}
			this.modifiedProjectNestedFields.get(field)!.add(nestedKey);
		}
	}

	assertProjectTrustedForWrite(): void {
		if (!this.state.projectTrusted) {
			throw new Error("Project is not trusted; refusing to write project settings");
		}
	}

	recordError(scope: SettingsScope, error: unknown): Error {
		const recorded = toSettingsError(scope, error, this.state.settingsPaths[scope]);
		this.state.errors.push(recorded);
		return recorded.error;
	}

	/**
	 * Queue one warning naming every key of freshly loaded `settings` that Octocode does not read, one for a leftover
	 * `subagents.maxCost` key a project file cannot move, one naming every global-only key a project file sets (each does
	 * nothing there, `GLOBAL_ONLY_SETTINGS`), one for each invalid global `retention` value and one for
	 * each invalid `limits` value.
	 */
	recordIgnoredKeys(scope: SettingsScope, settings: Settings): void {
		const path = this.state.settingsPaths[scope];
		const ignoredKeys = ignoredSettingsKeys(settings);
		const ignored = describeIgnoredKeys(
			ignoredKeys.filter((key) => key !== "subagents.maxCost"),
			scope,
		);
		const messages = [
			...(ignored ? [ignored] : []),
			...(ignoredKeys.includes("subagents.maxCost") ? [MOVED_MAX_COST_KEY] : []),
			...(scope === "project" ? globalOnlyWarning(globalOnlyKeysIn(settings)) : retentionProblems(settings.retention)),
			...limitsProblems(settings.limits, scope === "project" ? "project" : "global"),
		];
		for (const message of messages) this.state.warnings.push({ scope, ...(path ? { path } : {}), message });
	}

	private stamp(scope: SettingsScope, field: keyof Settings, nestedKey?: string): void {
		const marks = this.marks[scope];
		marks.set(field, ++this.markCount);
		if (nestedKey) marks.set(`${field}\0${nestedKey}`, this.markCount);
	}

	/** Clears the keys this flush wrote (`seen`: their marks when it was snapshotted), keeping any marked again since. */
	private clearFlushed(
		scope: SettingsScope,
		seen: ReadonlyMap<string, number>,
		fields: ReadonlySet<keyof Settings>,
		nested: ReadonlyMap<keyof Settings, ReadonlySet<string>>,
	): void {
		const marks = this.marks[scope];
		const live = scope === "global" ? this.modifiedFields : this.modifiedProjectFields;
		const liveNested = scope === "global" ? this.modifiedNestedFields : this.modifiedProjectNestedFields;
		const settled = (key: string) => marks.get(key) === seen.get(key);
		for (const [field, keys] of nested) {
			for (const key of keys) {
				if (!settled(`${field}\0${key}`)) continue;
				liveNested.get(field)?.delete(key);
				marks.delete(`${field}\0${key}`);
			}
			if (liveNested.get(field)?.size === 0) liveNested.delete(field);
		}
		for (const field of fields) {
			if (!settled(field)) continue;
			live.delete(field);
			marks.delete(field);
		}
	}

	clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
		} else {
			this.modifiedProjectFields.clear();
			this.modifiedProjectNestedFields.clear();
		}
		this.marks[scope].clear();
	}

	/**
	 * Write the snapshot's changed fields into the scope's file. A storage that can defer its commit decides the content
	 * now (readers in this process see it at once) and writes off the event loop; later changes join a write that has not
	 * started. Otherwise the write runs on this queue as a synchronous transaction.
	 */
	private enqueueWrite(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields: Map<keyof Settings, Set<string>>,
	): Promise<Error | undefined> {
		const seen = new Map(this.marks[scope]);
		const cleared = () => this.clearFlushed(scope, seen, modifiedFields, modifiedNestedFields);
		const merge = (current: string | undefined) =>
			mergeScopedSettings(current, snapshotSettings, modifiedFields, modifiedNestedFields);
		const storage = this.state.storage;
		if (storage.withLockDeferred && settingsWritesDeferred()) {
			let written: Promise<void>;
			try {
				if (scope === "project") this.assertProjectTrustedForWrite();
				written = storage.withLockDeferred(scope, merge);
			} catch (error) {
				return Promise.resolve(this.recordError(scope, error));
			}
			const settled = written.then(
				() => {
					cleared();
					return undefined;
				},
				(error: unknown) => this.recordError(scope, error),
			);
			this.writeQueue = Promise.all([this.writeQueue, settled]).then(() => undefined);
			return settled;
		}
		const written = this.writeQueue
			.then(() => {
				if (scope === "project") {
					this.assertProjectTrustedForWrite();
				}
				storage.withLock(scope, merge);
				cleared();
				return undefined;
			})
			.catch((error: unknown) => this.recordError(scope, error));
		this.writeQueue = written.then(() => undefined);
		return written;
	}

	private cloneModifiedNestedFields(source: Map<keyof Settings, Set<string>>): Map<keyof Settings, Set<string>> {
		const snapshot = new Map<keyof Settings, Set<string>>();
		for (const [key, value] of source.entries()) {
			snapshot.set(key, new Set(value));
		}
		return snapshot;
	}

	/** Resolves with this attempt's error, if any; ordinary setters still report it through diagnostics. */
	save(): Promise<Error | undefined> {
		const state = this.state;
		state.settings = effectiveSettings(state);

		if (state.globalSettingsLoadError) {
			return Promise.resolve(state.globalSettingsLoadError);
		}

		const snapshotGlobalSettings = structuredClone(state.globalSettings);
		const modifiedFields = new Set(this.modifiedFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedNestedFields);

		return this.enqueueWrite("global", snapshotGlobalSettings, modifiedFields, modifiedNestedFields);
	}

	private saveProjectSettings(settings: Settings): Promise<Error | undefined> {
		const state = this.state;
		this.assertProjectTrustedForWrite();
		state.projectSettings = structuredClone(settings);
		state.settings = effectiveSettings(state);

		if (state.projectSettingsLoadError) {
			return Promise.resolve(state.projectSettingsLoadError);
		}

		const snapshotProjectSettings = structuredClone(state.projectSettings);
		const modifiedFields = new Set(this.modifiedProjectFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedProjectNestedFields);
		return this.enqueueWrite("project", snapshotProjectSettings, modifiedFields, modifiedNestedFields);
	}

	/** `nestedKey` writes only that key of an object field, keeping keys another process wrote meanwhile. */
	updateProjectSettings(
		field: keyof Settings | readonly (keyof Settings)[],
		update: (settings: Settings) => void,
		nestedKey?: string,
	): void {
		void this.updateProjectSettingsAndWait(field, update, nestedKey);
	}

	/** Like `updateProjectSettings`, resolving to the load or write error, if any; the in-memory change stays applied. */
	updateProjectSettingsAndWait(
		field: keyof Settings | readonly (keyof Settings)[],
		update: (settings: Settings) => void,
		nestedKey?: string,
	): Promise<Error | undefined> {
		this.assertProjectTrustedForWrite();
		const projectSettings = structuredClone(this.state.projectSettings);
		update(projectSettings);
		for (const key of typeof field === "string" ? [field] : field) this.markProjectModified(key, nestedKey);
		return this.saveProjectSettings(projectSettings);
	}
}

/** `current` file content with the changed fields of `snapshot` merged in: other fields stay as another process wrote them. */
function mergeScopedSettings(
	current: string | undefined,
	snapshotSettings: Settings,
	modifiedFields: Set<keyof Settings>,
	modifiedNestedFields: Map<keyof Settings, Set<string>>,
): string {
	const currentFileSettings =
		current !== undefined ? settingsObject(JSON.parse(stripBom(current)) as Record<string, unknown>) : {};
	const mergedSettings: Settings = { ...currentFileSettings };
	for (const field of modifiedFields) {
		const value = snapshotSettings[field];
		if (modifiedNestedFields.has(field) && typeof value === "object" && value !== null) {
			const nestedModified = modifiedNestedFields.get(field)!;
			const baseNested = (currentFileSettings[field] as Record<string, unknown>) ?? {};
			const inMemoryNested = value as Record<string, unknown>;
			const mergedNested = { ...baseNested };
			for (const nestedKey of nestedModified) {
				mergedNested[nestedKey] = inMemoryNested[nestedKey];
			}
			(mergedSettings as Record<string, unknown>)[field] = mergedNested;
		} else {
			(mergedSettings as Record<string, unknown>)[field] = value;
		}
	}

	return JSON.stringify(mergedSettings, null, 2);
}
