import type { ApplicationAsset } from "@octocodeai/octocode-contracts";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { Button } from "../ui/primitives.tsx";

export type AssetLoader = (id: string, signal?: AbortSignal) => Promise<Blob>;

export const MAX_CACHED_ASSETS = 32;
export const MAX_CACHED_BYTES = 32 * 1024 * 1024;

interface CachedAsset {
	value: unknown;
	bytes: number;
}

interface LoaderCache {
	epoch: number;
	entries: Map<string, CachedAsset>;
	bytes: number;
}

const DEFAULT_SCOPE = {};
const loaderCaches = new WeakMap<object, LoaderCache>();
let cacheEpoch = 0;

/** Clears expanded-asset LRU caches between tests. */
export function clearAssetExpansionCacheForTests(): void {
	cacheEpoch += 1;
}

function getLoaderCache(scope: object = DEFAULT_SCOPE): LoaderCache {
	const existing = loaderCaches.get(scope);
	if (existing && existing.epoch === cacheEpoch) return existing;
	const fresh: LoaderCache = { epoch: cacheEpoch, entries: new Map(), bytes: 0 };
	loaderCaches.set(scope, fresh);
	return fresh;
}

function readCache<T>(scope: object | undefined, key: string): { value: T } | undefined {
	const cache = getLoaderCache(scope);
	const entry = cache.entries.get(key);
	if (!entry) return undefined;
	cache.entries.delete(key);
	cache.entries.set(key, entry);
	return { value: entry.value as T };
}

function entryBytes(asset: ApplicationAsset, value: unknown): number {
	const declared = typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size > 0 ? asset.size : 0;
	const measured = typeof value === "string" ? value.length * 2 : 0;
	return Math.max(declared, measured, 1);
}

function writeCache(scope: object | undefined, key: string, value: unknown, bytes: number): void {
	const cache = getLoaderCache(scope);
	const previous = cache.entries.get(key);
	if (previous) {
		cache.entries.delete(key);
		cache.bytes -= previous.bytes;
	}
	if (bytes > MAX_CACHED_BYTES) return;
	cache.entries.set(key, { value, bytes });
	cache.bytes += bytes;
	while (cache.entries.size > MAX_CACHED_ASSETS || cache.bytes > MAX_CACHED_BYTES) {
		const oldest = cache.entries.keys().next();
		if (oldest.done) break;
		const removed = cache.entries.get(oldest.value);
		cache.entries.delete(oldest.value);
		if (removed) cache.bytes -= removed.bytes;
	}
}

/** Full message/tool payloads use the same schema validation as streamed content before entering a renderer. */
export function useAssetExpansion<T extends { full?: ApplicationAsset }>(
	asset: ApplicationAsset | undefined,
	loadAsset: AssetLoader,
	decode: (value: unknown, previous?: T) => T,
) {
	const read = useAssetRead<T>(asset, loadAsset);
	return {
		available: asset !== undefined,
		value: read.loaded?.value,
		loading: read.loading,
		error: read.error,
		load: () => read.run((current, signal) => expandAssetChain(current, loadAsset, decode, signal)),
	};
}

/**
 * The result, progress and failure of reading one asset revision. Each is kept with the revision it belongs to, so
 * when the asset changes the view shows that revision's state, not a previous revision's result or error.
 */
export function useAssetRead<T>(asset: ApplicationAsset | undefined, scope?: object) {
	const key = asset && `${asset.id}:${asset.revision ?? ""}`;
	const [loaded, setLoaded] = useState<{ key: string; value: T }>();
	const [pending, setPending] = useState<string>();
	const [failure, setFailure] = useState<{ key: string; message: string }>();
	const controllerRef = useRef<AbortController | null>(null);
	useEffect(() => {
		return () => {
			controllerRef.current?.abort();
			controllerRef.current = null;
			setPending((current) => (current === key ? undefined : current));
		};
	}, [key]);
	return {
		loaded: loaded?.key === key ? loaded : undefined,
		loading: key !== undefined && pending === key,
		error: failure && failure.key === key ? failure.message : "",
		async run(read: (asset: ApplicationAsset, signal: AbortSignal) => Promise<T>) {
			if (!asset || !key) return;
			const cached = readCache<T>(scope, key);
			if (cached) {
				setFailure(undefined);
				setLoaded({ key, value: cached.value });
				return;
			}
			controllerRef.current?.abort();
			const controller = new AbortController();
			controllerRef.current = controller;
			setPending(key);
			setFailure(undefined);
			try {
				const value = await read(asset, controller.signal);
				if (controller.signal.aborted) return;
				writeCache(scope, key, value, entryBytes(asset, value));
				setLoaded({ key, value });
			} catch (cause) {
				if (controller.signal.aborted) return;
				setFailure({ key, message: errorMessage(cause) });
			} finally {
				if (controllerRef.current === controller) {
					controllerRef.current = null;
					setPending((current) => (current === key ? undefined : current));
				}
			}
		},
	};
}

/** The host may reference another bounded projection; never follow cyclic or unlimited chains. */
async function expandAssetChain<T extends { full?: ApplicationAsset }>(
	asset: ApplicationAsset,
	loadAsset: AssetLoader,
	decode: (value: unknown, previous?: T) => T,
	signal?: AbortSignal,
): Promise<T> {
	const seen = new Set<string>();
	let current = asset;
	let result: T | undefined;
	for (let depth = 0; depth < 8; depth++) {
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
		if (seen.has(current.id)) throw new Error("Content reference cycle detected");
		seen.add(current.id);
		result = decode(JSON.parse(await (await loadAsset(current.id, signal)).text()), result);
		if (!result.full) return result;
		current = result.full;
	}
	throw new Error("Content reference depth limit reached (8)");
}

export function AssetExpansionButton({
	expansion,
	label,
}: {
	expansion: { available: boolean; value?: unknown; loading: boolean; error: string; load: () => Promise<void> };
	label: string;
}) {
	return (
		<>
			{expansion.available && expansion.value === undefined && (
				<Button size="sm" loading={expansion.loading} onClick={expansion.load}>
					{label}
				</Button>
			)}
			{expansion.error && <p role="alert">{expansion.error}</p>}
		</>
	);
}
