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
/** All the requests and waits of one passage call, so a hung endpoint costs this and no more. */
const DEFAULT_DEADLINE_MS = 30_000;
/** The same for a question: someone is waiting on the answer, so less, and one retry. */
const DEFAULT_QUERY_DEADLINE_MS = 12_000;
const QUERY_ATTEMPTS = 2;
/** After a call that ran out of tries, calls fail at once for this long instead of waiting out their own. */
const DEFAULT_DOWN_MS = 30_000;
/** How much of a server's error text is kept in a message. */
const BODY_LIMIT = 200;
/** How much of an error body is read at all. */
const BODY_READ = 8192;
/** A key is taken out of a text even when only this much of its start is left. */
const MIN_KEY_FRAGMENT = 6;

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
	/** One request's own limit. */
	timeoutMs?: number;
	/** The limit on a whole call to `embed`, across its requests and waits. */
	deadlineMs?: number;
	/** The same for `embedQuery`, which also gets one retry at most. */
	queryDeadlineMs?: number;
	/** How long a call that ran out of tries makes later calls fail at once. */
	downMs?: number;
	/** For tests: how a wait is spent. */
	sleep?: (ms: number) => Promise<void>;
}

export class OpenAIProvider implements EmbeddingProvider {
	readonly model: string;
	readonly dim: number;
	readonly source: string;
	readonly batchSize: number;
	private readonly options: Omit<OpenAIOptions, "apiKey">;
	/** Private to the class, so printing the provider cannot show it. */
	readonly #apiKey: string | undefined;
	/** Set by a call that ran out of tries: until then later calls fail with the same error. */
	#down: { until: number; at: number; error: EmbeddingError } | undefined;
	/** Every spelling of the key worth taking out of a text, longest first. */
	readonly #spellings: string[];
	/**
	 * Every start of a spelling of six characters or more, longest first, and the
	 * first six characters they all begin with. The key never changes, so these
	 * are made once here and not for every text `redact` is given.
	 */
	readonly #fragments: string[];
	readonly #heads: string[];

	constructor(options: OpenAIOptions) {
		const { apiKey, ...rest } = options;
		this.#apiKey = apiKey === "" ? undefined : apiKey;
		this.#spellings = this.#apiKey === undefined ? [] : spellings(this.#apiKey);
		this.#fragments = fragmentsOf(this.#spellings);
		this.#heads = [
			...new Set(this.#fragments.map((f) => f.slice(0, MIN_KEY_FRAGMENT))),
		];
		this.options = rest;
		this.model = `${OPENAI_PROVIDER}:${options.modelName}`;
		this.dim = options.dim;
		this.source = options.source;
		this.batchSize = options.batchSize ?? DEFAULT_BATCH;
	}

	/** Passages and questions are embedded alike: this API has no such distinction. */
	embedQuery(texts: string[]): Promise<Float32Array[]> {
		const { maxAttempts = DEFAULT_ATTEMPTS } = this.options;
		return this.call(
			texts,
			Math.min(maxAttempts, QUERY_ATTEMPTS),
			this.options.queryDeadlineMs ?? DEFAULT_QUERY_DEADLINE_MS,
		);
	}

	embed(texts: string[]): Promise<Float32Array[]> {
		return this.call(
			texts,
			this.options.maxAttempts ?? DEFAULT_ATTEMPTS,
			this.options.deadlineMs ?? DEFAULT_DEADLINE_MS,
		);
	}

	/**
	 * Every batch of one call, inside one deadline. A call that fails in a way
	 * that may pass (the endpoint is down or hung) also makes the next ones
	 * fail at once for a while, so a dead endpoint costs one wait, not one per
	 * question or per write.
	 */
	private async call(
		texts: string[],
		attempts: number,
		deadlineMs: number,
	): Promise<Float32Array[]> {
		const now = Date.now();
		if (this.#down !== undefined && now < this.#down.until) {
			const seconds = Math.max(1, Math.round((now - this.#down.at) / 1000));
			throw new EmbeddingError(
				`not sent: the endpoint failed ${seconds} second${seconds === 1 ? "" : "s"} ago: ${this.#down.error.message}`,
				true,
			);
		}
		const deadline = now + deadlineMs;
		const vectors: Float32Array[] = [];
		try {
			for (let start = 0; start < texts.length; start += this.batchSize) {
				vectors.push(
					...(await this.request(
						texts.slice(start, start + this.batchSize),
						attempts,
						deadline,
					)),
				);
			}
		} catch (error) {
			if (error instanceof EmbeddingError && error.retryable) {
				this.#down = {
					until: Date.now() + (this.options.downMs ?? DEFAULT_DOWN_MS),
					at: Date.now(),
					error,
				};
			}
			throw error;
		}
		return vectors;
	}

	/** One batch, retried while the server says it is busy or failing, until the deadline. */
	private async request(
		texts: string[],
		attempts: number,
		deadline: number,
	): Promise<Float32Array[]> {
		const {
			baseDelayMs = DEFAULT_BASE_DELAY_MS,
			maxDelayMs = DEFAULT_MAX_DELAY_MS,
			sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
		} = this.options;

		let last: EmbeddingError | undefined;
		for (let attempt = 1; attempt <= attempts; attempt++) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				break;
			}
			const outcome = await this.send(texts, remaining);
			if (!("retry" in outcome)) {
				return outcome.vectors;
			}
			last = outcome.error;
			if (!outcome.retry || attempt === attempts) {
				break;
			}
			const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
			const wait =
				outcome.retryAfterMs !== undefined
					? Math.min(maxDelayMs, outcome.retryAfterMs)
					: backoff * (0.5 + Math.random() / 2);
			if (wait >= deadline - Date.now()) {
				break;
			}
			await sleep(wait);
		}
		throw (
			last ??
			new EmbeddingError(
				`The embedding endpoint ${describeEndpoint(this.options.baseUrl)} did not answer in time.`,
				true,
			)
		);
	}

	/** One request: vectors, or the failure and whether another try may help. */
	private async send(
		texts: string[],
		remainingMs: number,
	): Promise<
		| { vectors: Float32Array[] }
		| {
				retry: boolean;
				error: EmbeddingError;
				retryAfterMs?: number;
		  }
	> {
		const { baseUrl, modelName } = this.options;
		const apiKey = this.#apiKey;
		const timeoutMs = Math.min(
			this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			remainingMs,
		);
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
					? `no answer within ${Math.max(1, Math.round(timeoutMs / 1000))}s`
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
			const said = await errorText(
				response,
				(text) => this.redact(text),
				(value) => this.redactValue(value),
			);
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
		// Each item says where it belongs (`index`). A server that gives none is
		// read in order; one that gives some, repeats one or points outside the
		// inputs cannot be trusted to say which vector is which text.
		const indexOf = (item: unknown): unknown =>
			typeof item === "object" && item !== null
				? (item as { index?: unknown }).index
				: undefined;
		const given = data.filter((item) => indexOf(item) !== undefined).length;
		const ordered: Array<unknown> = new Array(count);
		const filled = new Set<number>();
		for (const [position, item] of data.entries()) {
			const index = given === 0 ? position : indexOf(item);
			if (
				typeof index !== "number" ||
				!Number.isInteger(index) ||
				index < 0 ||
				index >= count ||
				filled.has(index)
			) {
				throw new EmbeddingError(
					`The embedding endpoint ${where} numbered its embeddings in a way that does not match the ${count} input${count === 1 ? "" : "s"}, so none of this reply was kept.`,
					true,
				);
			}
			filled.add(index);
			ordered[index] = (item as { embedding?: unknown } | null)?.embedding;
		}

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

	/**
	 * Text a server sent back, with the key taken out in every spelling a server
	 * is likely to echo it in (`spellings`), whole first, and then any start of
	 * one of them of six characters or more, which is what is left when the
	 * server (or a cut) ended the text inside it.
	 */
	private redact(text: string): string {
		let clean = text;
		for (const form of this.#spellings) {
			clean = clean.split(form).join("[key]");
		}
		// Every fragment begins with one of the heads, so a text with none of them
		// in it has nothing to take out, and the answer is the same without the
		// pass over every fragment.
		if (!this.#heads.some((head) => clean.includes(head))) {
			return clean;
		}
		for (const fragment of this.#fragments) {
			if (clean.includes(fragment)) {
				clean = clean.split(fragment).join("[key]");
			}
		}
		return clean;
	}

	/** A parsed JSON value with the key taken out of every string in it, names included. */
	private redactValue(value: unknown): unknown {
		if (typeof value === "string") {
			return this.redact(value);
		}
		if (Array.isArray(value)) {
			return value.map((item) => this.redactValue(item));
		}
		if (typeof value === "object" && value !== null) {
			return Object.fromEntries(
				Object.entries(value).map(([name, item]) => [
					this.redact(name),
					this.redactValue(item),
				]),
			);
		}
		return value;
	}
}

const KEY_VARIABLE_SETTING = "LATTICE_EMBED_API_KEY_ENV";

/**
 * The ways a key can come back in text: itself; escaped as JSON would (`\/`,
 * `\uXXXX` in either case); percent-encoded; and base64 (and base64url) of the
 * bare key and of `Bearer <key>`, at each of the three alignments it can have
 * inside a longer base64 text, so only the characters the key alone decides are
 * matched. Longest first, so a form is removed before a piece of it is.
 */
function spellings(key: string): string[] {
	const forms = new Set<string>([key]);
	const escaped = JSON.stringify(key).slice(1, -1);
	forms.add(escaped);
	forms.add(escaped.replaceAll("/", "\\/"));
	const unicode = [...key]
		.map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
		.join("");
	forms.add(unicode);
	forms.add(unicode.replace(/[a-f]/g, (c) => c.toUpperCase()));
	forms.add(encodeURIComponent(key));
	forms.add(encodeURI(key));
	// Form encoding writes a space as `+` and keeps `~` and a few more as they are.
	forms.add(encodeURIComponent(key).replace(/%20/g, "+"));
	for (const secret of [key, `Bearer ${key}`]) {
		const bytes = new TextEncoder().encode(secret);
		for (let filler = 0; filler < 3; filler++) {
			const padded = new Uint8Array(filler + bytes.length);
			padded.set(bytes, filler);
			const text = btoa(String.fromCharCode(...padded));
			const start = Math.ceil((8 * filler) / 6);
			const end = Math.floor((8 * padded.length) / 6);
			const standard = text.slice(start, end);
			forms.add(standard);
			forms.add(standard.replaceAll("+", "-").replaceAll("/", "_"));
		}
	}
	return [...forms]
		.filter((form) => form.length >= MIN_KEY_FRAGMENT)
		.sort((a, b) => b.length - a.length);
}

/** Each start of a spelling, from one character short of it down to `MIN_KEY_FRAGMENT`, once each, longest first. */
function fragmentsOf(forms: string[]): string[] {
	const fragments = new Set<string>();
	for (const form of forms) {
		for (let length = form.length - 1; length >= MIN_KEY_FRAGMENT; length--) {
			fragments.add(form.slice(0, length));
		}
	}
	return [...fragments].sort((a, b) => b.length - a.length);
}

/** The endpoint as a person should see it: no credentials, no query string. */
function describeEndpoint(baseUrl: string): string {
	try {
		const url = new URL(baseUrl);
		return `${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return "(an unreadable address)";
	}
}

/**
 * The start of a server's error answer: its `error.message` when it has one.
 * The key is taken out (`redact`) before the text is cut, never after, so a
 * key that crosses the cut is not left half showing.
 */
async function errorText(
	response: Response,
	redact: (text: string) => string,
	redactValue: (value: unknown) => unknown,
): Promise<string> {
	let text = "";
	try {
		text = (await response.text()).slice(0, BODY_READ);
	} catch {
		return "";
	}
	try {
		// Parsed before anything is taken out, so the key is found as the server
		// meant it (an escape decoded) and removed from every string value, then
		// the answer is read from what is left.
		const parsed = redactValue(JSON.parse(text)) as {
			error?: { message?: unknown } | string;
		} | null;
		const said =
			typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message;
		text = typeof said === "string" ? said : JSON.stringify(parsed);
	} catch {
		// Not JSON, or cut short: the text itself is the best there is, with the
		// key taken out in the spellings it has in raw text (JSON escapes too).
	}
	text = redact(text).replace(/\s+/g, " ").trim();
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

	if (
		env.LATTICE_EMBED_BASE_URL !== undefined &&
		env.LATTICE_EMBED_BASE_URL.trim() === ""
	) {
		// Falling back to the hosted API here would send the key and the notes
		// to a server the user did not choose.
		throw new Error(
			"LATTICE_EMBED_BASE_URL is set but empty. Unset it to use the hosted API, or give the endpoint's address.",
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
			// Never the variable's name here: a key pasted into the setting is a
			// valid-looking name, and this message reaches the agent.
			named
				? `${KEY_VARIABLE_SETTING} names a variable that is not set or is empty.`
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
