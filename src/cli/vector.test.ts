import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectProvider } from "../embed/provider.js";
import { runCli } from "./run.js";

/** A folder for a test's two files, and the home no test may touch. */
function setup(lines: string[]): { dir: string; inFile: string; home: string } {
	const dir = mkdtempSync(join(tmpdir(), "lattice-vector-"));
	const inFile = join(dir, "in.jsonl");
	writeFileSync(inFile, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
	return { dir, inFile, home: join(dir, "no-home") };
}

const run = (
	argv: string[],
	home: string,
	env: Record<string, string | undefined> = {},
) =>
	runCli({
		argv,
		env: { LATTICE_EMBED_PROVIDER: "hash", ...env, LATTICE_HOME: home },
	});

describe("lattice vector", () => {
	test("writes one vector a line, in order, and says the model and width on standard output", async () => {
		const { dir, inFile, home } = setup([
			JSON.stringify("the first text"),
			JSON.stringify({ text: "the second text" }),
			"",
			JSON.stringify('a "quoted"\nline'),
		]);
		const out = join(dir, "out.jsonl");

		const result = await run(["vector", "--in", inFile, "--out", out], home);

		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			model: "hash-512",
			dim: 512,
			count: 3,
			kind: "passage",
		});
		const rows = readFileSync(out, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as number[]);
		expect(rows).toHaveLength(3);
		for (const row of rows) {
			expect(row).toHaveLength(512);
		}
		// the same vectors the provider itself gives, in the order the texts came
		const provider = selectProvider({ LATTICE_EMBED_PROVIDER: "hash" });
		const expected = await provider.embed([
			"the first text",
			"the second text",
			'a "quoted"\nline',
		]);
		expect(rows[0]).toEqual(Array.from(expected[0]));
		expect(rows[2]).toEqual(Array.from(expected[2]));
		expect(rows[0]).not.toEqual(rows[1]);
		// the owner's alone
		expect(statSync(out).mode & 0o777).toBe(0o600);
	});

	test("takes the width and the question flag from the configured provider", async () => {
		const { dir, inFile, home } = setup([
			JSON.stringify("who is owed a reply"),
		]);
		const out = join(dir, "q.jsonl");

		const result = await run(
			["vector", "--query", "--in", inFile, "--out", out],
			home,
			{ LATTICE_EMBED_DIM: "64" },
		);

		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({
			model: "hash-64",
			dim: 64,
			count: 1,
			kind: "query",
		});
		expect(JSON.parse(readFileSync(out, "utf8"))).toHaveLength(64);
	});

	test("opens no store and makes no home", async () => {
		const { dir, inFile, home } = setup([JSON.stringify("anything")]);

		const result = await run(
			["vector", "--in", inFile, "--out", join(dir, "o.jsonl")],
			home,
		);

		expect(result.code).toBe(0);
		expect(existsSync(home)).toBe(false);
	});

	test("an empty input writes an empty file", async () => {
		const { dir, inFile, home } = setup([]);
		const out = join(dir, "o.jsonl");

		const result = await run(["vector", "--in", inFile, "--out", out], home);

		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout).count).toBe(0);
		expect(readFileSync(out, "utf8")).toBe("");
	});

	test("refuses a missing flag, a missing file and a line that is not a text, writing nothing", async () => {
		const { dir, inFile, home } = setup([
			JSON.stringify("fine"),
			"not json at all",
		]);
		const out = join(dir, "o.jsonl");

		const noOut = await run(["vector", "--in", inFile], home);
		const noFile = await run(
			["vector", "--in", join(dir, "absent.jsonl"), "--out", out],
			home,
		);
		const bad = await run(["vector", "--in", inFile, "--out", out], home);
		writeFileSync(inFile, `${JSON.stringify(42)}\n`);
		const number = await run(["vector", "--in", inFile, "--out", out], home);

		expect(noOut.code).toBe(1);
		expect(noOut.stderr).toContain("--out");
		expect(noFile.code).toBe(1);
		expect(bad.code).toBe(1);
		expect(bad.stderr).toContain("line 2 is not JSON");
		expect(number.code).toBe(1);
		expect(number.stderr).toContain("line 1 is not a JSON string");
		expect(existsSync(out)).toBe(false);
	});

	test("a provider that fails fails the command and leaves no output file", async () => {
		const { dir, inFile, home } = setup([JSON.stringify("poison pill")]);
		const out = join(dir, "o.jsonl");

		const result = await run(["vector", "--in", inFile, "--out", out], home, {
			LATTICE_EMBED_FAIL: "permanent:poison",
		});

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("vector failed");
		expect(existsSync(out)).toBe(false);
	});
});

describe("lattice vector, a write that cannot finish", () => {
	test("leaves no temporary file beside the output", async () => {
		const { dir, inFile, home } = setup([JSON.stringify("text")]);
		const out = join(dir, "is-a-folder");
		mkdirSync(out);

		const result = await run(["vector", "--in", inFile, "--out", out], home);

		expect(result.code).toBe(1);
		expect(readdirSync(dir).filter((name) => name.includes("vector"))).toEqual(
			[],
		);
	});
});
