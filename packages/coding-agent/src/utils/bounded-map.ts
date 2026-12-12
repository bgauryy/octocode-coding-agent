/** Insert into `map` at the newest position, evicting the oldest key when `limit` is positive and exceeded. */
export function putBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
	map.delete(key);
	map.set(key, value);
	if (limit > 0 && map.size > limit) map.delete(map.keys().next().value as K);
}
