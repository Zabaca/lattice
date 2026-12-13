import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ChildProvider } from "./child.js";
import { EmbeddingError } from "./errors.js";
import { selectProvider } from "./provider.js";

/**
 * The model in a child process that stops when idle. What it saves is memory,
 * which no command or tool shows, so the provider is driven directly: a real
 * child process (the entry point, as a server starts it) running the hash
 * provider, so no model is needed. `local.e2e.test.ts` runs the real model
 * through it.
 */
const MAIN = join(import.meta.dir, "..", "main.ts");

function child(idleMs: number, env: Record<string, string> = {}) {
	return new ChildProvider({
		model: "hash-512",
		dim: 512,
		source: "the built-in default",
		env: { ...process.env, LATTICE_EMBED_PROVIDER: "hash", ...env },
		idleMs,
		entry: MAIN,
	});
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The pid of the child the provider is running, once it is not `other`. */
async function startedChild(
	provider: ChildProvider,
	other?: number,
): Promise<number> {
	for (let i = 0; i < 100; i++) {
		if (provider.pid !== undefined && provider.pid !== other) {
			return provider.pid;
		}
		await wait(10);
	}
	throw new Error("no child started");
}

async function gone(pid: number): Promise<boolean> {
	for (let i = 0; i < 50 && alive(pid); i++) {
		await wait(20);
	}
	return !alive(pid);
}

describe("the embedding model in a child process", () => {
	test("its vectors are the ones the provider makes in process", async () => {
		const provider = child(10_000);
		const local = selectProvider({ LATTICE_EMBED_PROVIDER: "hash" });
		const texts = ["The orders table holds one row a purchase.", "Fog."];

		try {
			expect(await provider.embed(texts)).toEqual(await local.embed(texts));
			expect(await provider.embedQuery(["where are purchases"])).toEqual(
				await local.embedQuery(["where are purchases"]),
			);
		} finally {
			await provider.close();
		}
	});

	test("it starts on the first vector, stops when idle, and starts again on the next", async () => {
		const provider = child(150);
		expect(provider.pid).toBeUndefined();

		await provider.embed(["one"]);
		const first = provider.pid;
		expect(first).toBeNumber();
		expect(alive(first as number)).toBe(true);

		expect(await gone(first as number)).toBe(true);
		expect(provider.pid).toBeUndefined();

		await provider.embedQuery(["two"]);
		expect(provider.pid).toBeNumber();
		expect(provider.pid).not.toBe(first);
		await provider.close();
	});

	test("a failure keeps its kind across the process boundary", async () => {
		const provider = child(10_000, {
			LATTICE_EMBED_FAIL: "permanent:never-embeds",
		});

		try {
			const failure = await provider
				.embed(["fine", "this never-embeds"])
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(EmbeddingError);
			expect((failure as EmbeddingError).retryable).toBe(false);
			expect((failure as EmbeddingError).message).toBe(
				"injected permanent failure",
			);

			// The child is still there and still answers.
			expect(await provider.embed(["fine"])).toHaveLength(1);
		} finally {
			await provider.close();
		}
	});

	test("a child that dies is replaced on the next call", async () => {
		const provider = child(10_000);

		await provider.embed(["one"]);
		const first = provider.pid as number;
		process.kill(first, "SIGKILL");
		expect(await gone(first)).toBe(true);
		await wait(50);

		expect(await provider.embed(["two"])).toHaveLength(1);
		expect(provider.pid).not.toBe(first);
		await provider.close();
	});

	test("a child that dies while answering is asked again in a fresh one, once", async () => {
		const provider = child(10_000, { LATTICE_EMBEDDER_DELAY_MS: "400" });
		const local = selectProvider({ LATTICE_EMBED_PROVIDER: "hash" });

		const pending = provider.embed(["a passage being written"]);
		const first = await startedChild(provider);
		await wait(150);
		process.kill(first, "SIGKILL");

		expect(await pending).toEqual(
			await local.embed(["a passage being written"]),
		);
		expect(provider.pid).not.toBe(first);
		await provider.close();
	});

	test("when the fresh child dies too, the request fails as retryable", async () => {
		const provider = child(10_000, { LATTICE_EMBEDDER_DELAY_MS: "400" });

		const pending = provider
			.embed(["a passage being written"])
			.catch((error: unknown) => error);
		const first = await startedChild(provider);
		await wait(150);
		process.kill(first, "SIGKILL");
		const second = await startedChild(provider, first);
		await wait(150);
		process.kill(second, "SIGKILL");

		const failure = await pending;
		expect(failure).toBeInstanceOf(EmbeddingError);
		expect((failure as EmbeddingError).retryable).toBe(true);
	});

	test("close stops it", async () => {
		const provider = child(10_000);
		await provider.embed(["one"]);
		const pid = provider.pid as number;

		await provider.close();

		expect(await gone(pid)).toBe(true);
		expect(provider.pid).toBeUndefined();
	});
});

describe("which provider a server gets", () => {
	test("a real model in a server runs in a child; with an idle time of 0, in process", () => {
		const cached = {
			LATTICE_EMBED_PROVIDER: "local",
			LATTICE_HOME: "/nonexistent-lattice-home",
		};

		expect(selectProvider(cached, undefined, { isolate: true })).toBeInstanceOf(
			ChildProvider,
		);
		expect(
			selectProvider(
				{ ...cached, LATTICE_EMBED_IDLE_SECONDS: "0" },
				undefined,
				{ isolate: true },
			),
		).not.toBeInstanceOf(ChildProvider);
		expect(selectProvider(cached)).not.toBeInstanceOf(ChildProvider);
	});

	test("the hash provider is never isolated: it holds nothing", () => {
		expect(
			selectProvider({ LATTICE_EMBED_PROVIDER: "hash" }, undefined, {
				isolate: true,
			}),
		).not.toBeInstanceOf(ChildProvider);
	});
});
