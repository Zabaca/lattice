import { describe, expect, test } from "bun:test";
import { DEFAULT_IDLE_SECONDS, IdleHeld, resolveIdleMs } from "./idle.js";

/**
 * Letting the model go when it sits unused has no behaviour a command or a
 * tool can show (the answers are the same either way; only the process's
 * memory differs), so the holder is tested directly, with a counted stand-in
 * for the model and short waits.
 */
function counted(idleMs: number) {
	const counts = { loads: 0, releases: 0 };
	const held = new IdleHeld({
		load: async () => {
			counts.loads++;
			return { generation: counts.loads };
		},
		release: () => {
			counts.releases++;
		},
		idleMs,
	});
	return { held, counts };
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("a model held while in use and let go when idle", () => {
	test("it is loaded on first use and shared by the uses after", async () => {
		const { held, counts } = counted(1_000);

		expect(held.loaded).toBe(false);
		const first = await held.use(async (value) => value.generation);
		const second = await held.use(async (value) => value.generation);

		expect([first, second]).toEqual([1, 1]);
		expect(counts).toEqual({ loads: 1, releases: 0 });
		expect(held.loaded).toBe(true);
		await held.release();
	});

	test("unused for the idle time, it is let go, and loaded again on the next use", async () => {
		const { held, counts } = counted(30);

		await held.use(async () => undefined);
		await wait(80);

		expect(held.loaded).toBe(false);
		expect(counts).toEqual({ loads: 1, releases: 1 });

		const again = await held.use(async (value) => value.generation);
		expect(again).toBe(2);
		await held.release();
	});

	test("it is not let go while a use is in flight, however long it runs", async () => {
		const { held, counts } = counted(20);
		await held.use(async () => undefined);

		const slow = held.use(async (value) => {
			await wait(80);
			return value.generation;
		});
		await wait(40);
		await held.release();

		expect(held.loaded).toBe(true);
		expect(await slow).toBe(1);
		expect(counts.releases).toBe(0);
		await wait(60);
		expect(counts).toEqual({ loads: 1, releases: 1 });
	});

	test("each use restarts the idle time", async () => {
		const { held, counts } = counted(60);

		for (let i = 0; i < 4; i++) {
			await held.use(async () => undefined);
			await wait(30);
		}

		expect(counts.releases).toBe(0);
		await wait(60);
		expect(counts.releases).toBe(1);
	});

	test("an idle time of 0 keeps it loaded", async () => {
		const { held, counts } = counted(0);

		await held.use(async () => undefined);
		await wait(30);

		expect(held.loaded).toBe(true);
		expect(counts.releases).toBe(0);
	});

	test("a failed load holds nothing, and the next use tries again", async () => {
		let attempts = 0;
		const held = new IdleHeld({
			load: async () => {
				attempts++;
				if (attempts === 1) {
					throw new Error("no weights");
				}
				return attempts;
			},
			release: () => undefined,
			idleMs: 1_000,
		});

		await expect(held.use(async (value) => value)).rejects.toThrow(
			"no weights",
		);
		expect(held.loaded).toBe(false);
		expect(await held.use(async (value) => value)).toBe(2);
		await held.release();
	});
});

describe("LATTICE_EMBED_IDLE_SECONDS", () => {
	test("unset is ten minutes", () => {
		expect(DEFAULT_IDLE_SECONDS).toBe(600);
		expect(resolveIdleMs({})).toBe(600_000);
	});

	test("a whole number of seconds, 0 included", () => {
		expect(resolveIdleMs({ LATTICE_EMBED_IDLE_SECONDS: "90" })).toBe(90_000);
		expect(resolveIdleMs({ LATTICE_EMBED_IDLE_SECONDS: "0" })).toBe(0);
	});

	test("anything else is an error naming the setting", () => {
		for (const raw of ["ten", "-5", "1.5"]) {
			expect(() => resolveIdleMs({ LATTICE_EMBED_IDLE_SECONDS: raw })).toThrow(
				"LATTICE_EMBED_IDLE_SECONDS",
			);
		}
	});
});
