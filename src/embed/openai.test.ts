import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { inspect } from "node:util";
import { runCli } from "../cli/run.js";
import { openStore } from "../store/open.js";
import { at, connect, storeHome } from "../store/testing.js";
import { EmbeddingError } from "./errors.js";
import { createOpenAIProvider, OpenAIProvider } from "./openai.js";
import { selectProvider } from "./provider.js";

/**
 * The OpenAI-compatible provider against a small server of our own: no
 * network, no real key. The server answers like an embeddings endpoint, in
 * whatever way a test scripts, and records what it was sent.
 */

const KEY = "sk-test-0123456789abcdef-NOT-A-REAL-KEY";
const DIM = 8;

interface Seen {
	path: string;
	authorization: string | null;
	body: { model?: string; input: string[]; dimensions?: number };
}

type Script = (
	seen: Seen,
	count: number,
) => Response | Promise<Response> | undefined;

interface Fake {
	url: string;
	seen: Seen[];
	script: Script | undefined;
	stop(): void;
}

const running: Fake[] = [];
afterEach(() => {
	for (const fake of running.splice(0)) {
		fake.stop();
	}
});

/** A vector of `dim` numbers that depends on the text, not unit length. */
function vectorFor(text: string, dim = DIM): number[] {
	return Array.from(
		{ length: dim },
		(_, i) => ((text.charCodeAt(i % text.length) ?? 1) % 7) + i + 1,
	);
}

function ok(inputs: string[], dim = DIM, reverse = false): Response {
	const data = inputs.map((text, index) => ({
		object: "embedding",
		index,
		embedding: vectorFor(text, dim),
	}));
	return Response.json({
		object: "list",
		data: reverse ? data.reverse() : data,
	});
}

function fakeServer(script?: Script): Fake {
	const seen: Seen[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const record: Seen = {
				path: new URL(request.url).pathname,
				authorization: request.headers.get("authorization"),
				body: await request.json(),
			};
			seen.push(record);
			return (
				(await fake.script?.(record, seen.length)) ??
				(record.path === "/v1/embeddings"
					? ok(record.body.input)
					: new Response("not found", { status: 404 }))
			);
		},
	});
	const fake: Fake = {
		url: `http://127.0.0.1:${server.port}/v1`,
		seen,
		script,
		stop: () => void server.stop(true),
	};
	running.push(fake);
	return fake;
}

/** A provider on the fake, with waits that cost nothing and are recorded. */
function providerOn(
	fake: Fake,
	extra: Partial<ConstructorParameters<typeof OpenAIProvider>[0]> = {},
) {
	const waits: number[] = [];
	const provider = new OpenAIProvider({
		baseUrl: fake.url,
		modelName: "fake-embed",
		dim: DIM,
		apiKey: KEY,
		source: "test",
		sleep: async (ms) => {
			waits.push(ms);
		},
		...extra,
	});
	return { provider, waits };
}

function envFor(fake: Fake, extra: Record<string, string> = {}) {
	return {
		LATTICE_EMBED_PROVIDER: "openai",
		LATTICE_EMBED_BASE_URL: fake.url,
		LATTICE_EMBED_MODEL: "fake-embed",
		LATTICE_EMBED_DIM: String(DIM),
		LATTICE_EMBED_API_KEY_ENV: "FAKE_EMBED_KEY",
		FAKE_EMBED_KEY: KEY,
		LATTICE_EMBED_RETRY_BASE_MS: "1",
		...extra,
	};
}

const norm = (v: Float32Array) => Math.sqrt(v.reduce((n, x) => n + x * x, 0));

describe("a request", () => {
	test("posts the inputs to <base>/embeddings with the key and the model, and returns unit vectors in input order", async () => {
		const fake = fakeServer((seen) => ok(seen.body.input, DIM, true));
		const { provider } = providerOn(fake);

		const vectors = await provider.embed(["alpha", "beta"]);

		expect(fake.seen).toHaveLength(1);
		expect(fake.seen[0].path).toBe("/v1/embeddings");
		expect(fake.seen[0].authorization).toBe(`Bearer ${KEY}`);
		expect(fake.seen[0].body).toEqual({
			model: "fake-embed",
			input: ["alpha", "beta"],
		});
		expect(vectors).toHaveLength(2);
		for (const v of vectors) {
			expect(v).toHaveLength(DIM);
			expect(norm(v)).toBeCloseTo(1, 5);
		}
		// The server answered in reverse; the indexes put them back.
		const [first] = vectorFor("alpha");
		const length = Math.sqrt(vectorFor("alpha").reduce((n, x) => n + x * x, 0));
		expect(vectors[0][0]).toBeCloseTo(first / length, 5);
	});

	test("a question is embedded as a passage is: this API has no difference", async () => {
		const fake = fakeServer();
		const { provider } = providerOn(fake);
		const [asked] = await provider.embedQuery(["what"]);
		const [stored] = await provider.embed(["what"]);
		expect(Array.from(asked)).toEqual(Array.from(stored));
	});

	test("dimensions are asked for only when LATTICE_EMBED_REQUEST_DIMENSIONS says so", async () => {
		const fake = fakeServer();
		await providerOn(fake).provider.embed(["a"]);
		await providerOn(fake, { requestDimensions: true }).provider.embed(["a"]);
		expect(fake.seen[0].body.dimensions).toBeUndefined();
		expect(fake.seen[1].body.dimensions).toBe(DIM);
	});

	test("no key, no Authorization header", async () => {
		const fake = fakeServer();
		await providerOn(fake, { apiKey: undefined }).provider.embed(["a"]);
		expect(fake.seen[0].authorization).toBeNull();
	});
});

describe("batching", () => {
	test("many inputs go in requests of the batch size, and come back in order", async () => {
		const fake = fakeServer();
		const { provider } = providerOn(fake, { batchSize: 32 });
		const texts = Array.from({ length: 70 }, (_, i) => `passage ${i}`);

		const vectors = await provider.embed(texts);

		expect(fake.seen.map((s) => s.body.input.length)).toEqual([32, 32, 6]);
		expect(vectors).toHaveLength(70);
		const length = (text: string) =>
			Math.sqrt(vectorFor(text).reduce((n, x) => n + x * x, 0));
		for (const i of [0, 33, 69]) {
			expect(vectors[i][0]).toBeCloseTo(
				vectorFor(texts[i])[0] / length(texts[i]),
				5,
			);
		}
	});

	test("LATTICE_EMBED_BATCH sets the size", async () => {
		const fake = fakeServer();
		const provider = createOpenAIProvider(
			envFor(fake, { LATTICE_EMBED_BATCH: "2" }),
		);
		await provider.embed(["a", "b", "c"]);
		expect(fake.seen.map((s) => s.body.input.length)).toEqual([2, 1]);
	});
});

describe("when the endpoint is busy or failing", () => {
	test("429 and 5xx are retried with a growing wait, and Retry-After is honoured", async () => {
		const fake = fakeServer((seen, count) => {
			if (count === 1) {
				return new Response("slow down", {
					status: 429,
					headers: { "retry-after": "2" },
				});
			}
			if (count === 2) {
				return new Response("oops", { status: 503 });
			}
			if (count === 3) {
				return new Response("oops", { status: 500 });
			}
			return undefined;
		});
		const { provider, waits } = providerOn(fake, { baseDelayMs: 100 });

		const [vector] = await provider.embed(["a"]);

		expect(vector).toHaveLength(DIM);
		expect(fake.seen).toHaveLength(4);
		expect(waits).toHaveLength(3);
		expect(waits[0]).toBe(2000);
		expect(waits[1]).toBeGreaterThanOrEqual(100);
		expect(waits[1]).toBeLessThanOrEqual(200);
		expect(waits[2]).toBeGreaterThanOrEqual(200);
		expect(waits[2]).toBeLessThanOrEqual(400);
	});

	test("a Retry-After longer than the cap is cut to the cap", async () => {
		const fake = fakeServer((_, count) =>
			count === 1
				? new Response("", { status: 429, headers: { "retry-after": "3600" } })
				: undefined,
		);
		const { provider, waits } = providerOn(fake, { maxDelayMs: 5000 });
		await provider.embed(["a"]);
		expect(waits).toEqual([5000]);
	});

	test("after the last attempt the failure is retryable, so the passage waits for `lattice embed`", async () => {
		const fake = fakeServer(() => new Response("down", { status: 503 }));
		const { provider, waits } = providerOn(fake, { maxAttempts: 3 });

		const error = await provider.embed(["a"]).catch((e) => e);

		expect(error).toBeInstanceOf(EmbeddingError);
		expect((error as EmbeddingError).retryable).toBe(true);
		expect(error.message).toContain("HTTP 503");
		expect(fake.seen).toHaveLength(3);
		expect(waits).toHaveLength(2);
	});

	test("a request that gets no answer in time is retried like a 5xx", async () => {
		const fake = fakeServer(async (_, count) => {
			if (count === 1) {
				await Bun.sleep(300);
			}
			return undefined;
		});
		const { provider } = providerOn(fake, { timeoutMs: 50 });
		const [vector] = await provider.embed(["a"]);
		expect(vector).toHaveLength(DIM);
		expect(fake.seen).toHaveLength(2);
	});

	test("an endpoint that is not there is a retryable failure naming the address, not the key", async () => {
		const fake = fakeServer();
		const gone = providerOn(fake, { maxAttempts: 2 });
		fake.stop();

		const error = await gone.provider.embed(["a"]).catch((e) => e);

		expect(error).toBeInstanceOf(EmbeddingError);
		expect((error as EmbeddingError).retryable).toBe(true);
		expect(error.message).toContain("127.0.0.1");
		expect(error.message).not.toContain(KEY);
	});

	test("a refusal of the input itself (400) is not retried and is permanent", async () => {
		const fake = fakeServer(
			() =>
				new Response(JSON.stringify({ error: { message: "input too long" } }), {
					status: 400,
				}),
		);
		const { provider, waits } = providerOn(fake);

		const error = await provider.embed(["a"]).catch((e) => e);

		expect(fake.seen).toHaveLength(1);
		expect(waits).toEqual([]);
		expect((error as EmbeddingError).retryable).toBe(false);
		expect(error.message).toContain("input too long");
	});

	test("a refused key (401) is not retried, and is not a verdict on the passage", async () => {
		const fake = fakeServer(() => new Response("no", { status: 401 }));
		const { provider } = providerOn(fake);
		const error = await provider.embed(["a"]).catch((e) => e);
		expect(fake.seen).toHaveLength(1);
		expect((error as EmbeddingError).retryable).toBe(true);
		expect(error.message).toContain("LATTICE_EMBED_API_KEY_ENV");
	});

	test("a redirect is not followed, so the key goes nowhere else", async () => {
		const other = fakeServer();
		const fake = fakeServer(
			() =>
				new Response("", {
					status: 307,
					headers: { location: `${other.url}/embeddings` },
				}),
		);
		const { provider } = providerOn(fake);
		const error = await provider.embed(["a"]).catch((e) => e);
		expect(error.message).toContain("HTTP 307");
		expect(other.seen).toHaveLength(0);
	});
});

describe("a reply that does not fit", () => {
	test("a vector of another width is refused whole, naming the setting", async () => {
		const fake = fakeServer((seen) => ok(seen.body.input, DIM + 4));
		const { provider } = providerOn(fake);

		const error = await provider.embed(["a", "b"]).catch((e) => e);

		expect(error).toBeInstanceOf(EmbeddingError);
		expect(error.message).toContain(`returned ${DIM + 4} dimensions`);
		expect(error.message).toContain(`LATTICE_EMBED_DIM is ${DIM}`);
		expect((error as EmbeddingError).retryable).toBe(true);
		expect(fake.seen).toHaveLength(1);
	});

	test("the wrong number of embeddings, or none, is refused", async () => {
		const few = fakeServer((seen) => ok(seen.body.input.slice(1)));
		expect(
			await providerOn(few)
				.provider.embed(["a", "b"])
				.catch((e) => e.message),
		).toContain("did not return 2 embeddings");
		const junk = fakeServer(() =>
			Response.json({ data: [{ embedding: "x" }] }),
		);
		expect(
			await providerOn(junk)
				.provider.embed(["a"])
				.catch((e) => e.message),
		).toContain("not a list of numbers");
		const html = fakeServer(() => new Response("<html>", { status: 200 }));
		expect(
			await providerOn(html)
				.provider.embed(["a"])
				.catch((e) => e.message),
		).toContain("not JSON");
	});
});

describe("the key", () => {
	test("is in no error, whatever the server echoes back", async () => {
		const echoing = [
			new Response(`Incorrect API key provided: ${KEY}.`, { status: 401 }),
			new Response(JSON.stringify({ error: { message: `bad ${KEY} here` } }), {
				status: 400,
			}),
			new Response(`upstream said ${KEY}`, { status: 502 }),
		];
		for (const response of echoing) {
			const fake = fakeServer(() => response.clone());
			const { provider } = providerOn(fake, { maxAttempts: 2 });
			const error = await provider.embed(["a"]).catch((e) => e);
			expect(error).toBeInstanceOf(EmbeddingError);
			expect(String(error.message)).not.toContain(KEY);
			expect(
				JSON.stringify(error, Object.getOwnPropertyNames(error)),
			).not.toContain(KEY);
		}
	});

	test("is in no log line, on success or failure", async () => {
		const lines: string[] = [];
		const spies = (["log", "error", "warn", "info", "debug"] as const).map(
			(m) =>
				spyOn(console, m).mockImplementation((...args: unknown[]) => {
					lines.push(args.map(String).join(" "));
				}),
		);
		const written: string[] = [];
		const stderr = spyOn(process.stderr, "write").mockImplementation(((
			chunk: unknown,
		) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stderr.write);
		try {
			const good = fakeServer();
			await providerOn(good).provider.embed(["a"]);
			const bad = fakeServer(() => new Response(KEY, { status: 500 }));
			await providerOn(bad, { maxAttempts: 2 })
				.provider.embed(["a"])
				.catch(() => {});
		} finally {
			for (const spy of spies) spy.mockRestore();
			stderr.mockRestore();
		}
		expect([...lines, ...written].join("\n")).not.toContain(KEY);
	});

	test("is never read from the setting that names its variable", () => {
		const fake = fakeServer();
		const pasted = "sk-pasted-key-0123456789";
		const message = (() => {
			try {
				createOpenAIProvider(
					envFor(fake, { LATTICE_EMBED_API_KEY_ENV: pasted }),
				);
			} catch (error) {
				return (error as Error).message;
			}
			return "";
		})();
		expect(message).toContain("name of an environment variable");
		expect(message).not.toContain(pasted);
	});
});

describe("the key at the edges", () => {
	test("a key that crosses the cut of a long error is taken out before the cut, so no start of it is left", async () => {
		for (const lead of [180, 190, 195, 199, 8190]) {
			const bodies = [
				`${"x".repeat(lead)}${KEY} and more after it`,
				JSON.stringify({ error: { message: `${"x".repeat(lead)}${KEY}` } }),
			];
			for (const body of bodies) {
				const fake = fakeServer(() => new Response(body, { status: 400 }));
				const { provider } = providerOn(fake);
				const error = await provider.embed(["a"]).catch((e) => e);
				expect(error).toBeInstanceOf(EmbeddingError);
				// Not the key, and not any start of it of six characters or more.
				for (let length = 6; length <= KEY.length; length++) {
					expect(error.message).not.toContain(KEY.slice(0, length));
				}
			}
		}
	});

	test("a server that ends its text inside the key leaves no start of it either", async () => {
		const fake = fakeServer(
			() => new Response(`Incorrect key: ${KEY.slice(0, 14)}`, { status: 401 }),
		);
		const { provider } = providerOn(fake);
		const error = await provider.embed(["a"]).catch((e) => e);
		expect(error.message).not.toContain(KEY.slice(0, 8));
	});

	test("a key pasted into the setting that names its variable is in no message, even when it looks like a name", () => {
		const fake = fakeServer();
		const pasted = "sk0123456789abcdefABCDEF";
		for (const env of [
			envFor(fake, { LATTICE_EMBED_API_KEY_ENV: pasted }),
			{ ...envFor(fake, { LATTICE_EMBED_API_KEY_ENV: pasted }), [pasted]: "" },
		]) {
			const message = (() => {
				try {
					createOpenAIProvider(env);
				} catch (error) {
					return (error as Error).message;
				}
				return "";
			})();
			expect(message).toContain("LATTICE_EMBED_API_KEY_ENV");
			expect(message).not.toContain(pasted);
		}
	});

	test("printing the provider cannot show the key", () => {
		const fake = fakeServer();
		const { provider } = providerOn(fake);
		expect(inspect(provider, { depth: 5, showHidden: true })).not.toContain(
			KEY,
		);
		expect(JSON.stringify(provider)).not.toContain(KEY);
		expect(String(Object.values(provider))).not.toContain(KEY);
	});
});

describe("the key, echoed in another spelling", () => {
	// Characters that every encoding treats differently: / + =
	const ODD = "sk-te/st+0123=456789abcdef/NOT+A=REAL/KEY";
	const unicode = (key: string, upper: boolean) =>
		[...key]
			.map((c) => {
				const hex = c.charCodeAt(0).toString(16).padStart(4, "0");
				return `\\u${upper ? hex.toUpperCase() : hex}`;
			})
			.join("");
	const b64 = (text: string, filler: number) => btoa("y".repeat(filler) + text);

	/** Each spelling, with a piece of it that no text may still contain. */
	const spellings: Array<[string, string, string]> = [
		["the key", ODD, ODD.slice(0, 14)],
		["JSON escaped slashes", ODD.replaceAll("/", "\\/"), "te\\/st"],
		["unicode escapes", unicode(ODD, false), unicode(ODD, false).slice(0, 18)],
		[
			"unicode escapes, capitals",
			unicode(ODD, true),
			unicode(ODD, true).slice(0, 18),
		],
		[
			"URL encoded",
			encodeURIComponent(ODD),
			encodeURIComponent(ODD).slice(0, 14),
		],
		["base64 of the bare key", b64(ODD, 0), b64(ODD, 0).slice(0, 14)],
		[
			"base64 of Bearer and the key",
			b64(`Bearer ${ODD}`, 0),
			b64(`Bearer ${ODD}`, 0).slice(0, 14),
		],
		[
			"base64 inside a longer text, one byte in",
			b64(ODD, 1),
			b64(ODD, 1).slice(6, 20),
		],
		[
			"base64 inside a longer text, two bytes in",
			b64(ODD, 2),
			b64(ODD, 2).slice(6, 20),
		],
		[
			"base64 of Bearer and the key, one byte in",
			b64(`Bearer ${ODD}`, 1),
			b64(`Bearer ${ODD}`, 1).slice(6, 20),
		],
	];
	const wrappers: Array<[string, (echo: string, lead: string) => string]> = [
		["plain text", (echo, lead) => `${lead}${echo} and more after it`],
		[
			"error.message",
			(echo, lead) => JSON.stringify({ error: { message: `${lead}${echo}` } }),
		],
		[
			"a field other than error",
			(echo, lead) => JSON.stringify({ detail: `${lead}${echo}`, code: 7 }),
		],
		[
			"a nested list",
			(echo, lead) =>
				JSON.stringify({ errors: [{ msg: `${lead}${echo}` }], status: "bad" }),
		],
	];

	for (const [name, echo, piece] of spellings) {
		test(`${name} is taken out of the error, at every offset around the cut`, async () => {
			for (const [, wrap] of wrappers) {
				for (const lead of [0, 150, 180, 190, 195, 199, 200, 8180]) {
					const body = wrap(echo, "x".repeat(lead));
					const fake = fakeServer(() => new Response(body, { status: 400 }));
					const error = await providerOn(fake, { apiKey: ODD })
						.provider.embed(["a"])
						.catch((e) => e);
					expect(error).toBeInstanceOf(EmbeddingError);
					expect(error.message).not.toContain(piece);
					expect(error.message).not.toContain(ODD.slice(0, 8));
				}
			}
		});
	}

	test("the JSON of another shape is shown with the key out, not as it came", async () => {
		const fake = fakeServer(
			() =>
				new Response(
					JSON.stringify({ detail: `bad ${ODD.replaceAll("/", "\\/")}` }),
					{ status: 400 },
				),
		);
		const error = await providerOn(fake, { apiKey: ODD })
			.provider.embed(["a"])
			.catch((e) => e);
		expect(error.message).toContain("[key]");
		expect(error.message).toContain("detail");
	});
});

describe("a reply that numbers its embeddings wrongly", () => {
	const item = (index: number | undefined, text: string) => ({
		...(index === undefined ? {} : { index }),
		embedding: vectorFor(text),
	});

	test("a repeated, out-of-range or half-missing index is refused as a soft failure", async () => {
		for (const data of [
			[item(0, "a"), item(0, "b")],
			[item(0, "a"), item(2, "b")],
			[item(0, "a"), item(-1, "b")],
			[item(0, "a"), item(undefined, "b")],
			[item(0.5, "a"), item(1, "b")],
		]) {
			const fake = fakeServer(() => Response.json({ data }));
			const error = await providerOn(fake)
				.provider.embed(["a", "b"])
				.catch((e) => e);
			expect(error).toBeInstanceOf(EmbeddingError);
			expect((error as EmbeddingError).retryable).toBe(true);
			expect(error.message).toContain("numbered its embeddings");
		}
	});

	test("a server that gives no index at all is read in order", async () => {
		const fake = fakeServer(() =>
			Response.json({
				data: [item(undefined, "a"), item(undefined, "b")],
			}),
		);
		const vectors = await providerOn(fake).provider.embed(["a", "b"]);
		expect(vectors).toHaveLength(2);
	});
});

describe("a hung endpoint", () => {
	test("costs one deadline for the whole call, not one per request", async () => {
		const fake = fakeServer(async () => {
			await Bun.sleep(2000);
			return undefined;
		});
		const { provider } = providerOn(fake, {
			timeoutMs: 5000,
			deadlineMs: 150,
			batchSize: 1,
		});
		const started = Date.now();
		const error = await provider.embed(["a", "b", "c"]).catch((e) => e);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(error).toBeInstanceOf(EmbeddingError);
		expect((error as EmbeddingError).retryable).toBe(true);
		expect(fake.seen).toHaveLength(1);
	});

	test("a question gets one retry, a write the full set", async () => {
		const fake = fakeServer(() => new Response("down", { status: 503 }));
		await providerOn(fake, { downMs: 0 })
			.provider.embedQuery(["q"])
			.catch(() => {});
		expect(fake.seen).toHaveLength(2);
		await providerOn(fake, { downMs: 0 })
			.provider.embed(["p"])
			.catch(() => {});
		expect(fake.seen).toHaveLength(2 + 4);
	});

	test("after a call ran out of tries the next ones fail at once, for a while", async () => {
		const fake = fakeServer(() => new Response("down", { status: 503 }));
		const { provider } = providerOn(fake, { maxAttempts: 2 });
		const first = await provider.embed(["a"]).catch((e) => e);
		const seen = fake.seen.length;
		const second = await provider.embedQuery(["b"]).catch((e) => e);
		expect(fake.seen).toHaveLength(seen);
		expect(second.message).toMatch(
			/^not sent: the endpoint failed 1 second ago: /,
		);
		expect(second.message).toContain(first.message);
		expect((second as EmbeddingError).retryable).toBe(true);
		// A refusal of the input itself says nothing about the endpoint.
		const picky = fakeServer(() => new Response("no", { status: 400 }));
		const other = providerOn(picky).provider;
		await other.embed(["a"]).catch(() => {});
		await other.embed(["b"]).catch(() => {});
		expect(picky.seen).toHaveLength(2);
	});
});

describe("choosing it", () => {
	test("LATTICE_EMBED_PROVIDER=openai gives the provider, in this process, even for a server that isolates", () => {
		const fake = fakeServer();
		const provider = selectProvider(envFor(fake), undefined, { isolate: true });
		expect(provider).toBeInstanceOf(OpenAIProvider);
		expect(provider.model).toBe("openai:fake-embed");
		expect(provider.dim).toBe(DIM);
		expect(provider.batchSize).toBe(32);
		expect(provider.source).toBe(
			"LATTICE_EMBED_MODEL and LATTICE_EMBED_DIM and LATTICE_EMBED_BASE_URL",
		);
	});

	test("the model and the width have no default and are named when missing", () => {
		const fake = fakeServer();
		const { LATTICE_EMBED_MODEL: _m, ...noModel } = envFor(fake);
		const { LATTICE_EMBED_DIM: _d, ...noDim } = envFor(fake);
		expect(() => selectProvider(noModel)).toThrow("LATTICE_EMBED_MODEL");
		expect(() => selectProvider(noDim)).toThrow("LATTICE_EMBED_DIM");
		expect(() => selectProvider({ ...noDim, LATTICE_EMBED_DIM: "0" })).toThrow(
			"LATTICE_EMBED_DIM",
		);
	});

	test("the hosted API needs a key, and says which variable", () => {
		const hosted = {
			LATTICE_EMBED_PROVIDER: "openai",
			LATTICE_EMBED_MODEL: "text-embedding-3-small",
			LATTICE_EMBED_DIM: "1536",
		};
		expect(() => selectProvider(hosted)).toThrow("OPENAI_API_KEY");
		expect(selectProvider({ ...hosted, OPENAI_API_KEY: KEY }).model).toBe(
			"openai:text-embedding-3-small",
		);
	});

	test("a named variable that is empty is an error that does not repeat its name", () => {
		const fake = fakeServer();
		const message = (() => {
			try {
				selectProvider(envFor(fake, { FAKE_EMBED_KEY: "" }));
			} catch (error) {
				return (error as Error).message;
			}
			return "";
		})();
		expect(message).toContain("is not set or is empty");
		expect(message).not.toContain("FAKE_EMBED_KEY");
	});

	test("a base URL that is set but blank is refused, not replaced by the hosted API", () => {
		const fake = fakeServer();
		for (const blank of ["", "   "]) {
			expect(() =>
				selectProvider(envFor(fake, { LATTICE_EMBED_BASE_URL: blank })),
			).toThrow("set but empty");
		}
	});

	test("a server of one's own needs no key, and is not sent the hosted one", async () => {
		const fake = fakeServer();
		const {
			LATTICE_EMBED_API_KEY_ENV: _n,
			FAKE_EMBED_KEY: _k,
			...local
		} = envFor(fake);
		const provider = selectProvider({ ...local, OPENAI_API_KEY: KEY });
		await provider.embed(["a"]);
		expect(fake.seen[0].authorization).toBeNull();
	});

	test("a key is not sent in clear to another machine", () => {
		expect(() =>
			selectProvider({
				LATTICE_EMBED_PROVIDER: "openai",
				LATTICE_EMBED_BASE_URL: "http://embeddings.example.test/v1",
				LATTICE_EMBED_MODEL: "m",
				LATTICE_EMBED_DIM: "8",
				LATTICE_EMBED_API_KEY_ENV: "K",
				K: KEY,
			}),
		).toThrow("unencrypted");
	});

	test("an address with credentials in it is refused without repeating them", () => {
		const url = "https://user:hunter2@embeddings.example.test/v1";
		const message = (() => {
			try {
				selectProvider({
					LATTICE_EMBED_PROVIDER: "openai",
					LATTICE_EMBED_BASE_URL: url,
					LATTICE_EMBED_MODEL: "m",
					LATTICE_EMBED_DIM: "8",
				});
			} catch (error) {
				return (error as Error).message;
			}
			return "";
		})();
		expect(message).toContain("username or password");
		expect(message).not.toContain("hunter2");
	});
});

/** The store, end to end, with the provider the environment names. */
describe("in the store", () => {
	function database(home: string) {
		return openStore(join(home, "store.db"));
	}

	test("a write embeds through the endpoint, and the space is recorded as the model and width", async () => {
		const fake = fakeServer();
		const home = await storeHome();
		const session = await connect(home, { env: envFor(fake) });
		try {
			// The fixture store is in the hash space; embed it into this one first.
			const moved = await runCli({
				argv: ["embed", "--reembed"],
				env: { ...envFor(fake), LATTICE_HOME: home },
			});
			expect(moved.code).toBe(0);
			expect(moved.stdout).toContain("openai:fake-embed (8 dimensions)");
			const afterEmbed = fake.seen.length;
			// A backlog goes out in batches, not one request a passage.
			const sent = fake.seen.reduce((n, s) => n + s.body.input.length, 0);
			expect(fake.seen.length).toBeLessThan(sent);

			const made = await session.call("create_note", {
				type: "Topic",
				title: "Pulsars",
				text: "Pulsars are spinning neutron stars.",
			});
			expect(made.isError).toBe(false);
			expect(made.body.search).toBeUndefined();
			expect(fake.seen.length).toBeGreaterThan(afterEmbed);

			const db = database(home);
			const rows = db
				.query<{ model: string; dim: number }, []>(
					"SELECT DISTINCT model, dim FROM chunk_embeddings",
				)
				.all();
			db.close();
			expect(rows).toEqual([{ model: "openai:fake-embed", dim: DIM }]);
		} finally {
			await session.close();
		}
	});

	test("with the endpoint down a write lands, says keyword only, and `lattice embed` finishes it later", async () => {
		const fake = fakeServer();
		const home = await storeHome();
		const env = envFor(fake);
		await runCli({
			argv: ["embed", "--reembed"],
			env: { ...env, LATTICE_HOME: home },
		});
		const session = await connect(home, { env });
		try {
			fake.script = () => new Response("down", { status: 503 });
			const made = await session.call("create_note", {
				type: "Research",
				title: "Zirconium Alloys",
				text: "Zirconium alloys resist corrosion in reactors.",
			});
			expect(made.isError).toBe(false);
			expect(made.body.search).toMatch(
				/^1 new passages are found by keyword only: embedding failed/,
			);
			expect(String(made.body.search)).not.toContain(KEY);
			const found = await session.call("recall", {
				question: "zirconium corrosion reactors",
			});
			expect(at(found.body, "passages", 0, "note")).toBe(
				"research/zirconium-alloys",
			);

			fake.script = undefined;
			const later = await runCli({
				argv: ["embed"],
				env: { ...env, LATTICE_HOME: home },
			});
			expect(later.code).toBe(0);
			expect(later.stdout).toContain("Embedded 1 chunk");
		} finally {
			await session.close();
		}
	});

	test("a failure recorded for later carries no key either", async () => {
		const fake = fakeServer(() => new Response(`echo ${KEY}`, { status: 500 }));
		const home = await storeHome();
		const result = await runCli({
			argv: ["embed", "--reembed"],
			env: { ...envFor(fake), LATTICE_HOME: home },
		});
		expect(result.stdout + result.stderr).not.toContain(KEY);
		const db = database(home);
		const messages = db
			.query<{ message: string }, []>(
				"SELECT message FROM chunk_embed_failures",
			)
			.all();
		db.close();
		expect(messages.length).toBeGreaterThan(0);
		expect(messages.map((m) => m.message).join("\n")).not.toContain(KEY);
		// An outage costs one run of retries, not one per passage.
		expect(fake.seen.length).toBeLessThan(messages.length + 4);
	});

	test("a store in another space refuses, and names `lattice embed --reembed`", async () => {
		const fake = fakeServer();
		const home = await storeHome();
		await runCli({
			argv: ["embed"],
			env: { LATTICE_EMBED_PROVIDER: "hash", LATTICE_HOME: home },
		});
		const result = await runCli({
			argv: ["embed"],
			env: { ...envFor(fake), LATTICE_HOME: home },
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("hash-512");
		expect(result.stderr).toContain("openai:fake-embed");
		expect(result.stderr).toContain("lattice embed --reembed");
		expect(fake.seen).toHaveLength(0);
	});

	test("the same model at another width is another space", async () => {
		const fake = fakeServer((seen) => ok(seen.body.input, 4));
		const home = await storeHome();
		await runCli({
			argv: ["embed", "--reembed"],
			env: { ...envFor(fake), LATTICE_EMBED_DIM: "4", LATTICE_HOME: home },
		});
		const result = await runCli({
			argv: ["embed"],
			env: { ...envFor(fake), LATTICE_HOME: home },
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("(4 dimensions)");
		expect(result.stderr).toContain("(8 dimensions)");
		expect(result.stderr).toContain("lattice embed --reembed");
	});

	test("a wrong-width reply stores nothing", async () => {
		const fake = fakeServer((seen) => ok(seen.body.input, DIM + 1));
		const home = await storeHome();
		const result = await runCli({
			argv: ["embed", "--reembed"],
			env: { ...envFor(fake), LATTICE_HOME: home },
		});
		expect(result.stdout).toContain("Failed:");
		const db = database(home);
		const [{ n }] = db
			.query<{ n: number }, []>(
				"SELECT count(*) AS n FROM chunk_embeddings WHERE model = 'openai:fake-embed'",
			)
			.all();
		db.close();
		expect(n).toBe(0);
	});
});

describe("taking the key out of a text, once the key's spellings are made", () => {
	/** The algorithm as it was when it rebuilt the fragment list for every text. */
	const reference = (key: string, text: string): string => {
		const forms = new Set<string>([key]);
		const escaped = JSON.stringify(key).slice(1, -1);
		forms.add(escaped);
		forms.add(escaped.replaceAll("/", "\\/"));
		const unicode = [...key]
			.map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
			.join("");
		forms.add(unicode);
		forms.add(unicode.replace(/[a-f]/g, (c) => c.toUpperCase()));
		forms.add(encodeURIComponent(key));
		forms.add(encodeURI(key));
		forms.add(encodeURIComponent(key).replace(/%20/g, "+"));
		for (const secret of [key, `Bearer ${key}`]) {
			const bytes = new TextEncoder().encode(secret);
			for (let filler = 0; filler < 3; filler++) {
				const padded = new Uint8Array(filler + bytes.length);
				padded.set(bytes, filler);
				const b64 = btoa(String.fromCharCode(...padded));
				const standard = b64.slice(
					Math.ceil((8 * filler) / 6),
					Math.floor((8 * padded.length) / 6),
				);
				forms.add(standard);
				forms.add(standard.replaceAll("+", "-").replaceAll("/", "_"));
			}
		}
		const ordered = [...forms]
			.filter((form) => form.length >= 6)
			.sort((a, b) => b.length - a.length);
		let clean = text;
		for (const form of ordered) {
			clean = clean.split(form).join("[key]");
		}
		const fragments = new Set<string>();
		for (const form of ordered) {
			for (let length = form.length - 1; length >= 6; length--) {
				fragments.add(form.slice(0, length));
			}
		}
		for (const fragment of [...fragments].sort((a, b) => b.length - a.length)) {
			clean = clean.split(fragment).join("[key]");
		}
		return clean;
	};

	const KEYS = [
		KEY,
		"sk-te/st+0123=456789abcdef/NOT+A=REAL/KEY",
		"abcdef",
		"[key]sk-0123456789",
		`sk-proj-${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(8)}`,
	];
	const redactWith = (key: string, text: string): string =>
		(
			new OpenAIProvider({
				baseUrl: "https://example.test/v1",
				modelName: "m",
				dim: 3,
				apiKey: key,
				source: "test",
			}) as unknown as { redact(text: string): string }
		).redact(text);

	const textsFor = (key: string): string[] => [
		"",
		"nothing of the key here",
		"[key] already there",
		key,
		`before ${key} after`,
		`${key}${key}`,
		`cut: ${key.slice(0, 20)}`,
		`cut: ${key.slice(0, 7)} and ${key.slice(0, 6)} and ${key.slice(0, 5)}`,
		`escaped: ${JSON.stringify(key).slice(1, -1)} url: ${encodeURIComponent(key)}`,
		`b64: ${btoa(key)} ${btoa(`Bearer ${key}`)} ${btoa(`yy${key}`)}`,
		`{"error":{"message":"bad key ${key.slice(0, 12)}"}}`,
		`${"x".repeat(2000)}${key.slice(0, 30)}${"y".repeat(2000)}`,
		`${"[key]".repeat(50)}${key.slice(5)}`,
	];

	test("is byte for byte what it was, on keys and texts of every shape", () => {
		for (const key of KEYS) {
			for (const text of textsFor(key)) {
				expect(redactWith(key, text)).toBe(reference(key, text));
			}
		}
	});

	test("takes a 4.6 KB body well under 50 ms, as many times as it is asked", () => {
		const key = KEYS[4] as string;
		const provider = new OpenAIProvider({
			baseUrl: "https://example.test/v1",
			modelName: "m",
			dim: 3,
			apiKey: key,
			source: "test",
		}) as unknown as { redact(text: string): string };
		const plain = "lorem ipsum dolor sit amet ".repeat(170).slice(0, 4600);
		const echoing = `${`bad request ${key.slice(0, 40)} `.repeat(70)}`.slice(
			0,
			4600,
		);
		for (const body of [plain, echoing]) {
			const started = performance.now();
			for (let i = 0; i < 5; i++) {
				provider.redact(body);
			}
			expect((performance.now() - started) / 5).toBeLessThan(50);
		}
	});
});
