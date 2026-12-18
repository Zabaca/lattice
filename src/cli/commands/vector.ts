import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { embedGroups } from "../../embed/groups.js";
import { selectProvider } from "../../embed/provider.js";
import { workPath } from "../../utils/paths.js";
import { text } from "../flags.js";
import type { CommandContext, CommandOutput } from "../run.js";

/**
 * `lattice vector`: texts in, vectors out, for a program that keeps its own
 * store and only needs this machine's embedding model.
 *
 * It opens no Lattice store: it selects the configured provider (the same
 * environment variables as `embed` and `search`) and embeds. The local model's
 * weights are the one exception, fetched into the home's `models` folder the
 * first time, as `init` would (`LATTICE_OFFLINE=1` refuses that). The texts come from a file and the vectors go to a file, never
 * through standard output, because a pipe cuts a long answer short at
 * 64 KiB and the vectors of a handful of texts are longer than that.
 *
 * The input file is JSON Lines: each non-blank line is a JSON string (or an
 * object with a string `text`). The output file has one line per input text, in
 * the same order, each a JSON array of numbers. What was used (the model and
 * the width of every vector) is the one JSON line printed on standard output,
 * so a caller records the space the vectors belong to.
 */
export async function runVector(
	context: CommandContext,
): Promise<CommandOutput> {
	const inFile = text(context.flags.in);
	const outFile = text(context.flags.out);
	if (inFile === undefined || outFile === undefined) {
		return {
			code: 1,
			stderr: "vector needs both --in <file> and --out <file>.",
		};
	}

	let texts: string[];
	try {
		texts = readTexts(readFileSync(inFile, "utf8"), inFile);
	} catch (error) {
		return { code: 1, stderr: (error as Error).message };
	}

	const asQuery = context.flags.query !== undefined;
	const provider = selectProvider(context.env, context.report);
	const beside = workPath(outFile, "vector");
	try {
		const vectors: Float32Array[] = [];
		if (asQuery) {
			// A question is embedded as one (an asymmetric model is trained to be
			// told which it is given), one at a time as `recall` does, so a vector
			// here is the vector a search would make.
			for (const question of texts) {
				vectors.push(...(await provider.embedQuery([question])));
			}
		} else {
			for await (const group of embedGroups(provider, texts)) {
				for (const result of group.results) {
					if ("error" in result) {
						throw result.error;
					}
					vectors.push(result.vector);
				}
			}
		}
		if (vectors.length !== texts.length) {
			throw new Error(
				`The provider returned ${vectors.length} vectors for ${texts.length} texts.`,
			);
		}
		const lines = vectors.map((vector) => JSON.stringify(Array.from(vector)));
		// Written beside and renamed over, so a stop never leaves half a file,
		// and readable by its owner alone: the texts were someone's.
		writeFileSync(beside, lines.map((line) => `${line}\n`).join(""), {
			mode: 0o600,
		});
		renameSync(beside, outFile);
	} catch (error) {
		rmSync(beside, { force: true });
		const message = error instanceof Error ? error.message : String(error);
		return { code: 1, stderr: `vector failed: ${message}` };
	} finally {
		await provider.close?.();
	}

	return {
		code: 0,
		stdout: `${JSON.stringify({
			model: provider.model,
			dim: provider.dim,
			count: texts.length,
			kind: asQuery ? "query" : "passage",
		})}\n`,
	};
}

/** The texts a JSON Lines file holds, or the line that is not one. */
function readTexts(raw: string, file: string): string[] {
	const texts: string[] = [];
	raw.split("\n").forEach((line, index) => {
		if (line.trim() === "") {
			return;
		}
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			throw new Error(`${file} line ${index + 1} is not JSON.`);
		}
		const body =
			typeof value === "string"
				? value
				: typeof value === "object" &&
						value !== null &&
						typeof (value as { text?: unknown }).text === "string"
					? (value as { text: string }).text
					: undefined;
		if (body === undefined) {
			throw new Error(
				`${file} line ${index + 1} is not a JSON string (or an object with a string "text").`,
			);
		}
		texts.push(body);
	});
	return texts;
}
