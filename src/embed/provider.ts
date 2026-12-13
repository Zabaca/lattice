/**
 * Where vectors come from.
 *
 * Everything downstream (the embed phase, the writes, `recall`) talks to this
 * interface, so swapping the deterministic hash provider for a real local
 * model later is one module, not a rewrite.
 *
 * The default provider is `local`: a real model, run in this process, from
 * weights cached under the Lattice home. `openai` asks an OpenAI-compatible
 * endpoint instead (`openai.ts`). `hash` is the other one: a vector
 * derived from a hash of the text, not semantic and not meant to be, but
 * reproducible, model-free and network-free, which is what makes the whole
 * pipeline testable.
 */

import { ChildProvider } from "./child.js";
import { EmbeddingError } from "./errors.js";
import { resolveIdleMs } from "./idle.js";
import {
	createLocalProvider,
	type ProgressReporter,
	resolveModelSource,
} from "./local.js";
import { resolveModelChoice } from "./models.js";
import { createOpenAIProvider, OPENAI_PROVIDER } from "./openai.js";
import { STUB_PROVIDER, stubProviderFromEnv } from "./stub.js";

export { EmbeddingError } from "./errors.js";
export type { ModelSource, ProgressReporter } from "./local.js";
export { resolveModelSource } from "./local.js";
export type { ModelChoice, ModelSpec, Pooling } from "./models.js";
export {
	canonicalModelName,
	DEFAULT_MODEL,
	documentText,
	modelNames,
	queryText,
	resolveModelChoice,
	truncateAndRenormalize,
} from "./models.js";

/** Dimensions the hash provider emits unless `LATTICE_EMBED_DIM` says otherwise. */
const DEFAULT_DIM = 512;

export interface EmbeddingProvider {
	/** Recorded with every vector, so a model change can be spotted later. */
	readonly model: string;
	readonly dim: number;
	/**
	 * Where this model name came from — an environment variable, or the
	 * built-in default. It is only ever used in the message a user sees when
	 * their index and their configuration disagree, which is unreadable
	 * without it.
	 */
	readonly source: string;
	/**
	 * How many passages one call takes, for a provider where a call costs a
	 * round trip. Callers hand it that many at a time (`embedGroups`); absent,
	 * they hand it one.
	 */
	readonly batchSize?: number;
	/** One vector per input, in the same order. Inputs are passages to index. */
	embed(texts: string[]): Promise<Float32Array[]>;
	/**
	 * The same, for text that is a question rather than a passage. An
	 * asymmetric model is trained to be told which it is being given.
	 */
	embedQuery(texts: string[]): Promise<Float32Array[]>;
	/**
	 * Get whatever this provider needs onto the machine, reporting progress.
	 *
	 * `init` calls it so the one slow, network-shaped part of using Lattice
	 * happens where the user asked for it. A provider that needs nothing does
	 * not implement it.
	 */
	prepare?(report: ProgressReporter): Promise<void>;
	/** Let go of what the provider holds (a process, a model). */
	close?(): Promise<void>;
}

export interface SelectOptions {
	/**
	 * Run a real model in a child process that stops when idle, rather than in
	 * this one (`child.ts`). For a process that lives long and embeds now and
	 * then: a session's server. A command that runs and exits keeps it in
	 * process. `LATTICE_EMBED_IDLE_SECONDS=0` keeps it in process too.
	 */
	isolate?: boolean;
}

/**
 * Pick the provider named by the environment.
 *
 * An unrecognised name is an error rather than a silent fallback: a typo that
 * quietly indexes with the wrong model is worse than a failed command.
 */
export function selectProvider(
	env: Record<string, string | undefined>,
	report?: ProgressReporter,
	options: SelectOptions = {},
): EmbeddingProvider {
	const name = env.LATTICE_EMBED_PROVIDER?.trim() || "local";
	if (name === "local") {
		const idleMs = options.isolate ? resolveIdleMs(env) : 0;
		if (idleMs > 0) {
			const choice = resolveModelChoice(env);
			// Refuses here, as in process, when the model is missing and
			// downloading is off.
			resolveModelSource(env, choice.model);
			return new ChildProvider({
				model: choice.model.name,
				dim: choice.dim,
				source: choice.source,
				env,
				idleMs,
			});
		}
		return createLocalProvider(env, report);
	}
	if (name === OPENAI_PROVIDER) {
		// A request, not a model: nothing to load, so no child process either.
		return createOpenAIProvider(env);
	}
	if (name === STUB_PROVIDER) {
		return stubProviderFromEnv(env);
	}
	if (name !== "hash") {
		throw new Error(
			`Unknown embedding provider: ${name}. Known providers: local, hash, ${OPENAI_PROVIDER}, ${STUB_PROVIDER}.`,
		);
	}
	return new HashProvider(
		resolveDim(env),
		env.LATTICE_EMBED_DIM?.trim()
			? "LATTICE_EMBED_DIM"
			: "the built-in default",
		env.LATTICE_EMBED_FAIL?.trim(),
	);
}

function resolveDim(env: Record<string, string | undefined>): number {
	const raw = env.LATTICE_EMBED_DIM?.trim();
	if (!raw) {
		return DEFAULT_DIM;
	}
	const dim = Number.parseInt(raw, 10);
	if (!Number.isInteger(dim) || dim <= 0) {
		throw new Error(`LATTICE_EMBED_DIM must be a positive integer, got ${raw}`);
	}
	return dim;
}

/**
 * The deterministic provider: the same text always yields the same unit
 * vector, and two different texts practically never collide.
 */
class HashProvider implements EmbeddingProvider {
	readonly model: string;
	readonly dim: number;
	readonly source: string;
	/** `retryable:<substring>` or `permanent:<substring>` — see `parseFault`. */
	private readonly fault?: { retryable: boolean; match: string };

	constructor(dim: number, source: string, fault?: string) {
		this.dim = dim;
		this.model = `hash-${dim}`;
		this.source = source;
		this.fault = parseFault(fault);
	}

	/** A hash is symmetric: a question and a passage are hashed alike. */
	embedQuery(texts: string[]): Promise<Float32Array[]> {
		return this.embed(texts);
	}

	async embed(texts: string[]): Promise<Float32Array[]> {
		return texts.map((text) => {
			if (this.fault !== undefined && text.includes(this.fault.match)) {
				throw new EmbeddingError(
					`injected ${this.fault.retryable ? "retryable" : "permanent"} failure`,
					this.fault.retryable,
				);
			}
			return hashVector(text, this.dim);
		});
	}
}

/**
 * Fault injection, spelled `<retryable|permanent>:<substring>`.
 *
 * A deterministic provider cannot fail on its own, so there would otherwise be
 * no way to exercise the failure paths without a network or a model. Anything
 * unparseable is ignored rather than breaking an ordinary run.
 */
function parseFault(
	spec: string | undefined,
): { retryable: boolean; match: string } | undefined {
	if (!spec) {
		return undefined;
	}
	const separator = spec.indexOf(":");
	if (separator === -1) {
		return undefined;
	}
	const kind = spec.slice(0, separator);
	const match = spec.slice(separator + 1);
	if (match === "" || (kind !== "retryable" && kind !== "permanent")) {
		return undefined;
	}
	return { retryable: kind === "retryable", match };
}

/**
 * A unit vector derived from the text.
 *
 * SHA-256 gives 32 bytes; a counter prefix draws as many blocks as the
 * dimension needs. Each pair of bytes becomes one component in [-1, 1), and
 * the result is L2-normalized so a dot product is a cosine similarity.
 */
function hashVector(text: string, dim: number): Float32Array {
	const vector = new Float32Array(dim);
	let filled = 0;
	let block = 0;

	while (filled < dim) {
		const digest = new Bun.CryptoHasher("sha256")
			.update(`${block}:${text}`)
			.digest();
		for (let i = 0; i + 1 < digest.length && filled < dim; i += 2) {
			const value = (digest[i] << 8) | digest[i + 1];
			vector[filled] = value / 32768 - 1;
			filled++;
		}
		block++;
	}

	let magnitude = 0;
	for (const component of vector) {
		magnitude += component * component;
	}
	magnitude = Math.sqrt(magnitude);
	if (magnitude > 0) {
		for (let i = 0; i < dim; i++) {
			vector[i] /= magnitude;
		}
	}

	return vector;
}

/** A vector as the little-endian float32 BLOB the index stores. */
export function toBlob(vector: Float32Array): Uint8Array {
	const bytes = new Uint8Array(vector.length * 4);
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < vector.length; i++) {
		view.setFloat32(i * 4, vector[i], true);
	}
	return bytes;
}
