#!/usr/bin/env bun

/**
 * The process adapter over the CLI seam: argv and env in, streams and an exit
 * code out. All behavior lives in `runCli`.
 */

import { runCli } from "./cli/run.js";
import { EMBEDDER_ARG, serveEmbedder } from "./embed/child.js";

// A session's server runs its embedding model in a child started this way.
if (process.argv[2] === EMBEDDER_ARG) {
	await serveEmbedder(process.env);
}

/** Progress is written as it happens; the result carries the same lines. */
const result = await runCli({
	argv: process.argv.slice(2),
	env: process.env,
	cwd: process.cwd(),
	onProgress: (line) => process.stderr.write(`${line}\n`),
});

if (result.stdout) {
	process.stdout.write(result.stdout);
}
if (result.stderr) {
	process.stderr.write(
		result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`,
	);
}

process.exit(result.code);
