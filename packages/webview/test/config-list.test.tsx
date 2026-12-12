/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useConfigList } from "../src/app/config/use-config-list.ts";

afterEach(cleanup);

it("ignores an old repository's action and errors, including when switching back", async () => {
	const second = Promise.withResolvers<string>();
	const back = Promise.withResolvers<string>();
	const write = Promise.withResolvers<string>();
	const load = vi
		.fn(async () => "first")
		.mockImplementationOnce(async () => "first")
		.mockImplementationOnce(() => second.promise)
		.mockImplementationOnce(() => back.promise);
	const { result, rerender } = renderHook((repoId: string) => useConfigList(() => load(), "1", repoId), {
		initialProps: "a",
	});
	await waitFor(() => expect(result.current.list).toBe("first"));
	const saving = result.current.update(write.promise);
	rerender("b");
	expect(result.current.list).toBeUndefined();
	rerender("a");
	await act(async () => {
		second.reject(new Error("previous workspace"));
		write.resolve("late action");
		await saving;
	});
	expect(result.current.error).toBeUndefined();
	expect(result.current.list).toBeUndefined();
	await act(async () => back.resolve("new first"));
	expect(result.current.list).toBe("new first");
});

it("keeps a successful edit when a slower refresh returns, without refetching on callback churn", async () => {
	const refresh = Promise.withResolvers<string>();
	const load = vi
		.fn(async () => "initial")
		.mockImplementationOnce(async () => "initial")
		.mockImplementationOnce(() => refresh.promise);
	const { result, rerender } = renderHook((key: string) => useConfigList(() => load(), key), { initialProps: "1" });
	await waitFor(() => expect(result.current.list).toBe("initial"));
	rerender("1");
	expect(load).toHaveBeenCalledTimes(1);
	rerender("2");
	await act(async () => result.current.update(Promise.resolve("saved")));
	await act(async () => refresh.resolve("stale"));
	expect(result.current.list).toBe("saved");
	expect(load).toHaveBeenCalledTimes(2);
});

it("keeps the latest successful snapshot when row edits overlap and a later edit is refused", async () => {
	const { result } = renderHook(() => useConfigList(async () => "original", "1"));
	await waitFor(() => expect(result.current.list).toBe("original"));
	const slow = Promise.withResolvers<string>();
	const earlier = result.current.update(slow.promise);
	await act(async () => result.current.update(Promise.resolve("latest")));
	await act(async () => {
		slow.resolve("earlier");
		await earlier;
	});
	expect(result.current.list).toBe("latest");
	const delayed = Promise.withResolvers<string>();
	const saving = result.current.update(delayed.promise);
	await expect(result.current.update(Promise.reject(new Error("refused")))).rejects.toThrow("refused");
	await act(async () => {
		delayed.resolve("allowed");
		await saving;
	});
	expect(result.current.list).toBe("allowed");
});
