import { describe, expect, test } from "bun:test";
import { EmbeddingError } from "./errors.js";
import { type Embedded, embedGroups } from "./groups.js";
import type { EmbeddingProvider } from "./provider.js";

/** A provider that records each call and fails the ones a test says to. */
function provider(
	batchSize: number | undefined,
	fail: (texts: string[]) => EmbeddingError | undefined = () => undefined,
) {
	const calls: string[][] = [];
	const value: EmbeddingProvider = {
		model: "t",
		dim: 1,
		source: "test",
		batchSize,
		async embed(texts) {
			calls.push(texts);
			const error = fail(texts);
			if (error !== undefined) {
				throw error;
			}
			return texts.map(() => new Float32Array([1]));
		},
		embedQuery(texts) {
			return this.embed(texts);
		},
	};
	return { value, calls };
}

async function collect(p: EmbeddingProvider, texts: string[]) {
	const out: Embedded[] = [];
	for await (const group of embedGroups(p, texts)) {
		expect(group.start).toBe(out.length);
		out.push(...group.results);
	}
	return out;
}

describe("embedGroups", () => {
	test("a provider with no batch size is given one passage a call", async () => {
		const { value, calls } = provider(undefined);
		const out = await collect(value, ["a", "b", "c"]);
		expect(calls).toEqual([["a"], ["b"], ["c"]]);
		expect(out.every((r) => "vector" in r)).toBe(true);
	});

	test("a provider with a batch size is given that many", async () => {
		const { value, calls } = provider(2);
		await collect(value, ["a", "b", "c", "d", "e"]);
		expect(calls).toEqual([["a", "b"], ["c", "d"], ["e"]]);
	});

	test("a batch refused for good is retried a passage at a time, so only the bad one fails", async () => {
		const { value, calls } = provider(3, (texts) =>
			texts.includes("bad") ? new EmbeddingError("too long", false) : undefined,
		);
		const out = await collect(value, ["a", "bad", "c", "d"]);
		expect(out.map((r) => ("vector" in r ? "ok" : "failed"))).toEqual([
			"ok",
			"failed",
			"ok",
			"ok",
		]);
		expect(calls).toEqual([["a", "bad", "c"], ["a"], ["bad"], ["c"], ["d"]]);
	});

	test("once a batch fails in a way that may pass, the rest are not tried", async () => {
		const { value, calls } = provider(
			2,
			() => new EmbeddingError("down", true),
		);
		const out = await collect(value, ["a", "b", "c", "d", "e"]);
		expect(calls).toEqual([["a", "b"]]);
		expect(out).toHaveLength(5);
		expect(out.every((r) => "error" in r)).toBe(true);
	});

	test("a provider that takes one at a time keeps trying each", async () => {
		const { value, calls } = provider(
			undefined,
			() => new EmbeddingError("x", true),
		);
		await collect(value, ["a", "b"]);
		expect(calls).toEqual([["a"], ["b"]]);
	});
});
