/**
 * Embeddings from an OpenAI-compatible HTTP endpoint.
 *
 * Anything that answers `POST <base>/embeddings` the way OpenAI does works: the
 * hosted API, or a server on the user's own machine (Ollama, LM Studio,
 * llama.cpp's server, vLLM). Nothing is downloaded and no model is loaded, so
 * there is no child process either: the work is a request.
 *
 * Which endpoint and which model is configured by environment variables, as
 * everything else is, and the key is never one of them: a variable names
 * another variable (`LATTICE_EMBED_API_KEY_ENV`, `OPENAI_API_KEY` by default)
 * that holds it. The key goes into one header and nowhere else: it is not in an
 * error, a log line or a failure the store records, and any copy a server
 * echoes back in an error body is replaced before the text is kept.
 *
 * A vector means something only beside vectors from the same model at the same
 * width, so the space is `openai:<model>` at the configured dimension, and the
 * store refuses to mix it with another one (`state.ts`). A reply of any other
 * width is refused rather than stored.
 */

import { EmbeddingError } from "./errors.js";
import type { EmbeddingProvider } from "./provider.js";

export const OPENAI_PROVIDER = "openai";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_KEY_VARIABLE = "OPENAI_API_KEY";
/** Passages per request. Hosted APIs take far more; this keeps one reply small. */
const DEFAULT_BATCH = 32;
/** Requests made for one batch before giving up: the first and three retries. */
const DEFAULT_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 500;
/** The longest a single wait may be, whatever `Retry-After` asks for. */
const DEFAULT_MAX_DELAY_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** How much of a server's error text is kept in a message. */
const BODY_LIMIT = 200;

export interface OpenAIOptions {
	/** Where `/embeddings` hangs from, without a trailing slash. */
	baseUrl: string;
	/** The model name the server knows, as the user wrote it. */
	modelName: string;
	dim: number;
	/** Sent as a bearer token. Absent for a server that wants none. */
	apiKey?: string;
	source: string;
	/** Ask the server to shorten vectors (`dimensions`); models that cannot are refused by the server. */
	requestDimensions?: boolean;
	batchSize?: number;
	maxAttempts?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	timeoutMs?: number;
	/** For tests: how a wait is spent. */
	sleep?: (ms: number) => Promise<void>;
}

export class OpenAIProvider implements EmbeddingProvider {
	readonly model: string;
	readonly dim: number;
	readonly source: string;
	readonly batchSize: number;
	private readonly options: OpenAIOptions;

	constructor(options: OpenAIOptions) {
		this.options = options;
		this.model = `${OPENAI_PROVIDER}:${options.modelName}`;
		this.dim = options.dim;
		this.source = options.source;
		this.batchSize = options.batchSize ?? DEFAULT_BATCH;
	}

	/** Passages and questions are embedded alike: this API has no such distinction. */
	embedQuery(texts: string[]): Promise<Float32Array[]> {
		return this.embed(texts);
	}

	async embed(texts: string[]): Promise<Float32Array[]> {
		const vectors: Float32Array[] = [];
		for (let start = 0; start < texts.length; start += this.batchSize) {
			vectors.push(
				...(await this.request(texts.slice(start, start + this.batchSize))),
			);
		}
		return vectors;
	}

	/** One batch, retried while the server says it is busy or failing. */
	private async request(texts: string[]): Promise<Float32Array[]> {
		const {
			maxAttempts = DEFAULT_ATTEMPTS,
			baseDelayMs = DEFAULT_BASE_DELAY_MS,
			maxDelayMs = DEFAULT_MAX_DELAY_MS,
			sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
		} = this.options;

		let last: EmbeddingError | undefined;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const outcome = await this.send(texts);
			if (!("retry" in outcome)) {
				return outcome.vectors;
			}
			last = outcome.error;
			if (!outcome.retry || attempt === maxAttempts) {
				break;
			}
			const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
			const wait =
				outcome.retryAfterMs !== undefined
					? Math.min(maxDelayMs, outcome.retryAfterMs)
					: backoff * (0.5 + Math.random() / 2);
			await sleep(wait);
		}
		throw last ?? new EmbeddingError("Embedding failed.", true);
	}

	/** One request: vectors, or the failure and whether another try may help. */
	private async send(texts: string[]): Promise<
		| { vectors: Float32Array[] }
		| {
				retry: boolean;
				error: EmbeddingError;
				retryAfterMs?: number;
		  }
	> {
		const {
			baseUrl,
			modelName,
			apiKey,
			timeoutMs = DEFAULT_TIMEOUT_MS,
		} = this.options;
		const where = describeEndpoint(baseUrl);
		const body: Record<string, unknown> = { model: modelName, input: texts };
		if (this.options.requestDimensions) {
			body.dimensions = this.dim;
		}
		const headers: Record<string, string> = {
			"content-type": "application/json",
		};
		if (apiKey !== undefined) {
			headers.authorization = `Bearer ${apiKey}`;
		}

		let response: Response;
		try {
			response = await fetch(`${baseUrl}/embeddings`, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
				// A redirect would carry the key to wherever it points.
				redirect: "manual",
			});
		} catch (error) {
			const reason =
				error instanceof Error && error.name === "TimeoutError"
					? `no answer within ${Math.round(timeoutMs / 1000)}s`
					: "could not be reached";
			return {
				retry: true,
				error: new EmbeddingError(
					`The embedding endpoint ${where} ${reason}${this.detail(error)}.`,
					true,
				),
			};
		}

		if (!response.ok) {
			const said = this.redact(await errorText(response));
			const status = response.status;
			const message = `The embedding endpoint ${where} answered HTTP ${status}${said === "" ? "" : `: ${said}`}`;
			if (status === 429 || status >= 500 || status === 408) {
				return {
					retry: true,
					error: new EmbeddingError(message, true),
					retryAfterMs: retryAfter(response.headers.get("retry-after")),
				};
			}
			if (status === 401 || status === 403) {
				return {
					retry: false,
					error: new EmbeddingError(
						`${message} (the key was refused: check the variable named by ${KEY_VARIABLE_SETTING}, or the endpoint)`,
						true,
					),
				};
			}
			if (status >= 300 && status < 400) {
				return {
					retry: false,
					error: new EmbeddingError(
						`${message} (a redirect is not followed: set LATTICE_EMBED_BASE_URL to the final address)`,
						true,
					),
				};
			}
			if (status === 404) {
				return {
					retry: false,
					error: new EmbeddingError(
						`${message} (check LATTICE_EMBED_BASE_URL and LATTICE_EMBED_MODEL)`,
						true,
					),
				};
			}
			// The server understood and refused this input (too long, malformed):
			// the same text will be refused again.
			return { retry: false, error: new EmbeddingError(message, false) };
		}

		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			return {
				retry: true,
				error: new EmbeddingError(
					`The embedding endpoint ${where} answered with something that is not JSON.`,
					true,
				),
			};
		}
		try {
			return { vectors: this.vectorsFrom(payload, texts.length, where) };
		} catch (error) {
			// A reply of the wrong shape or width is a setup problem, not a verdict
			// on the text: fixing the setup makes the same text embeddable.
			return {
				retry: false,
				error:
					error instanceof EmbeddingError
						? error
						: new EmbeddingError(String(error), true),
			};
		}
	}

	/** The vectors of a reply, in input order, checked and made unit length. */
	private vectorsFrom(
		payload: unknown,
		count: number,
		where: string,
	): Float32Array[] {
		const data =
			typeof payload === "object" && payload !== null
				? (payload as { data?: unknown }).data
				: undefined;
		if (!Array.isArray(data) || data.length !== count) {
			throw new EmbeddingError(
				`The embedding endpoint ${where} did not return ${count} embedding${count === 1 ? "" : "s"} for ${count} input${count === 1 ? "" : "s"}.`,
				true,
			);
		}
		const ordered: Array<unknown> = new Array(count);
		data.forEach((item: unknown, position: number) => {
			const index =
				typeof item === "object" &&
				item !== null &&
				typeof (item as { index?: unknown }).index === "number"
					? (item as { index: number }).index
					: position;
			ordered[index] = (item as { embedding?: unknown } | null)?.embedding;
		});

		return ordered.map((embedding) => {
			if (
				!Array.isArray(embedding) ||
				!embedding.every((n) => typeof n === "number" && Number.isFinite(n))
			) {
				throw new EmbeddingError(
					`The embedding endpoint ${where} returned an embedding that is not a list of numbers.`,
					true,
				);
			}
			if (embedding.length !== this.dim) {
				throw new EmbeddingError(
					`${this.options.modelName} at ${where} returned ${embedding.length} dimensions, but LATTICE_EMBED_DIM is ${this.dim}. ` +
						`Vectors of different widths cannot be compared, so none of this reply was kept: set LATTICE_EMBED_DIM to ${embedding.length}` +
						(this.options.requestDimensions
							? ", or use a model that can return fewer dimensions."
							: ", or set LATTICE_EMBED_REQUEST_DIMENSIONS=1 if the model can return fewer dimensions on request."),
					true,
				);
			}
			return unit(Float32Array.from(embedding as number[]));
		});
	}

	/** Why a request threw, when that is safe and short enough to show. */
	private detail(error: unknown): string {
		const code =
			typeof error === "object" && error !== null
				? (error as { code?: unknown }).code
				: undefined;
		return typeof code === "string" ? ` (${code})` : "";
	}

	/** Text a server sent back, with the key taken out if it echoed it. */
	private redact(text: string): string {
		const key = this.options.apiKey;
		return key === undefined || key === ""
			? text
			: text.split(key).join("[key]");
	}
}

const KEY_VARIABLE_SETTING = "LATTICE_EMBED_API_KEY_ENV";

/** The endpoint as a person should see it: no credentials, no query string. */
function describeEndpoint(baseUrl: string): string {
	try {
		const url = new URL(baseUrl);
		return `${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return "(an unreadable address)";
	}
}

/** The start of a server's error answer: its `error.message` when it has one. */
async function errorText(response: Response): Promise<string> {
	let text = "";
	try {
		text = await response.text();
	} catch {
		return "";
	}
	try {
		const parsed = JSON.parse(text) as {
			error?: { message?: unknown } | string;
		};
		const said =
			typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
		if (typeof said === "string") {
			text = said;
		}
	} catch {
		// Not JSON: the text itself is the best there is.
	}
	text = text.replace(/\s+/g, " ").trim();
	return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT)}...` : text;
}

/** `Retry-After` as milliseconds, for the seconds form; the date form is not used. */
function retryAfter(header: string | null): number | undefined {
	if (header === null) {
		return undefined;
	}
	const seconds = Number(header);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

/** Scale to length one, so a dot product stays a cosine. A zero vector stays zero. */
function unit(vector: Float32Array): Float32Array {
	let magnitude = 0;
	for (const component of vector) {
		magnitude += component * component;
	}
	magnitude = Math.sqrt(magnitude);
	if (magnitude > 0) {
		for (let i = 0; i < vector.length; i++) {
			vector[i] /= magnitude;
		}
	}
	return vector;
}

/**
 * The provider `selectProvider` hands back for `LATTICE_EMBED_PROVIDER=openai`.
 *
 * Every setting that has no sensible default is required, and the refusals name
 * the variable, never a value: a key pasted where a variable's name belongs is
 * the one mistake an error message must not repeat.
 */
export function createOpenAIProvider(
	env: Record<string, string | undefined>,
): OpenAIProvider {
	const modelName = env.LATTICE_EMBED_MODEL?.trim();
	if (!modelName) {
		throw new Error(
			`The ${OPENAI_PROVIDER} provider needs LATTICE_EMBED_MODEL: the model name the endpoint knows.`,
		);
	}
	const rawDim = env.LATTICE_EMBED_DIM?.trim();
	const dim = Number(rawDim);
	if (!rawDim || !Number.isInteger(dim) || dim <= 0) {
		throw new Error(
			`The ${OPENAI_PROVIDER} provider needs LATTICE_EMBED_DIM: the width of the vectors the model returns, a positive integer.`,
		);
	}

	const baseUrl = parseBaseUrl(env.LATTICE_EMBED_BASE_URL);
	const apiKey = readKey(env, baseUrl);

	const batch = positive(env.LATTICE_EMBED_BATCH, "LATTICE_EMBED_BATCH");
	const source = ["LATTICE_EMBED_MODEL", "LATTICE_EMBED_DIM"]
		.concat(
			env.LATTICE_EMBED_BASE_URL?.trim() ? ["LATTICE_EMBED_BASE_URL"] : [],
		)
		.join(" and ");

	return new OpenAIProvider({
		baseUrl: baseUrl.href,
		modelName,
		dim,
		apiKey,
		source,
		requestDimensions: truthy(env.LATTICE_EMBED_REQUEST_DIMENSIONS),
		batchSize: batch,
		baseDelayMs: positive(
			env.LATTICE_EMBED_RETRY_BASE_MS,
			"LATTICE_EMBED_RETRY_BASE_MS",
		),
	});
}

/** The base URL without a trailing slash; plain http only for a machine's own server or no key. */
function parseBaseUrl(raw: string | undefined): { href: string; host: string } {
	const value = raw?.trim() || DEFAULT_BASE_URL;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(
			"LATTICE_EMBED_BASE_URL is not a URL (expected something like https://api.openai.com/v1).",
		);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("LATTICE_EMBED_BASE_URL must be an http or https URL.");
	}
	if (url.username !== "" || url.password !== "") {
		throw new Error(
			"LATTICE_EMBED_BASE_URL must not carry a username or password; the key goes in the variable LATTICE_EMBED_API_KEY_ENV names.",
		);
	}
	url.search = "";
	url.hash = "";
	return { href: url.href.replace(/\/+$/, ""), host: url.hostname };
}

/**
 * The key, read from the variable that holds it.
 *
 * The hosted API takes `OPENAI_API_KEY` unless another variable is named. Any
 * other endpoint gets a key only when a variable is named for it: a key that
 * happens to be in the environment for the hosted API is never sent to a server
 * the user pointed somewhere else.
 */
function readKey(
	env: Record<string, string | undefined>,
	baseUrl: { href: string; host: string },
): string | undefined {
	const named = env.LATTICE_EMBED_API_KEY_ENV?.trim();
	if (named && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(named)) {
		throw new Error(
			`${KEY_VARIABLE_SETTING} must be the name of an environment variable that holds the key, such as ${DEFAULT_KEY_VARIABLE}, not the key itself.`,
		);
	}
	const hosted = baseUrl.host === new URL(DEFAULT_BASE_URL).hostname;
	const variable = named || (hosted ? DEFAULT_KEY_VARIABLE : undefined);
	if (variable === undefined) {
		return undefined;
	}
	const key = env[variable]?.trim();
	if (!key) {
		throw new Error(
			named
				? `${KEY_VARIABLE_SETTING} names ${variable}, which is not set or is empty.`
				: `The hosted endpoint needs a key: set ${DEFAULT_KEY_VARIABLE}, or name another variable with ${KEY_VARIABLE_SETTING}.`,
		);
	}
	if (baseUrl.href.startsWith("http:") && !isLocalHost(baseUrl.host)) {
		throw new Error(
			"LATTICE_EMBED_BASE_URL is plain http to another machine, which would send the key unencrypted. Use https, or an endpoint on this machine.",
		);
	}
	return key;
}

function isLocalHost(host: string): boolean {
	return (
		host === "localhost" ||
		host === "127.0.0.1" ||
		host === "[::1]" ||
		host === "::1" ||
		host.endsWith(".localhost")
	);
}

function truthy(value: string | undefined): boolean {
	const raw = value?.trim().toLowerCase();
	return raw !== undefined && raw !== "" && raw !== "0" && raw !== "false";
}

function positive(raw: string | undefined, name: string): number | undefined {
	const value = raw?.trim();
	if (!value) {
		return undefined;
	}
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`${name} must be a positive integer, got ${value}`);
	}
	return parsed;
}
