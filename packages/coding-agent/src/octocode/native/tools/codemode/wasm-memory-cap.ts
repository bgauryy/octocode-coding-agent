/** One WebAssembly page. */
export const WASM_PAGE_BYTES = 65_536;

const uleb = (value: number): number[] => {
	const out: number[] = [];
	let rest = value >>> 0;
	do {
		let byte = rest & 0x7f;
		rest >>>= 7;
		if (rest !== 0) byte |= 0x80;
		out.push(byte);
	} while (rest !== 0);
	return out;
};

/**
 * `bytes` with its defined memory given a maximum of `maxPages` (or its own smaller maximum), so V8 refuses
 * `memory.grow` past it whatever the guest's allocator believes. QuickJS's `memoryLimit` is counted by QuickJS itself;
 * this ceiling holds when that count is wrong. Throws for a module without a defined 32-bit memory, a shared or 64-bit
 * memory, or one whose initial size is already above the ceiling: those are not the module this was written for.
 */
export function capWasmMemory(bytes: Uint8Array, maxPages: number): Uint8Array {
	if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d)
		throw new Error("not a WebAssembly module");
	let at = 8;
	const read = (): number => {
		let result = 0;
		let shift = 0;
		let byte: number;
		do {
			byte = bytes[at++] ?? 0;
			result |= (byte & 0x7f) << shift;
			shift += 7;
		} while (byte & 0x80);
		return result >>> 0;
	};
	while (at < bytes.length) {
		const start = at;
		const id = bytes[at++];
		const size = read();
		const end = at + size;
		if (id === 5) {
			const count = read();
			const memories: Array<{ min: number; max: number }> = [];
			for (let index = 0; index < count; index++) {
				const flags = bytes[at++] ?? 0;
				if (flags & ~1) throw new Error(`memory flags ${flags} (shared or 64-bit) are not capped here`);
				const min = read();
				const max = flags & 1 ? Math.min(read(), maxPages) : maxPages;
				if (min > max) throw new Error(`initial memory of ${min} pages is above the ${max}-page ceiling`);
				memories.push({ min, max });
			}
			const content = [...uleb(count), ...memories.flatMap(({ min, max }) => [1, ...uleb(min), ...uleb(max)])];
			const section = Uint8Array.from([5, ...uleb(content.length), ...content]);
			const out = new Uint8Array(start + section.length + (bytes.length - end));
			out.set(bytes.subarray(0, start), 0);
			out.set(section, start);
			out.set(bytes.subarray(end), start + section.length);
			return out;
		}
		at = end;
	}
	throw new Error("the module defines no memory to cap");
}
