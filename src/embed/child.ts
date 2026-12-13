/**
 * The embedding model in a process of its own, which goes away when idle.
 *
 * A session's server holds the model once it has embedded anything (a write,
 * a question), and a server lives as long as its session. Releasing the model
 * inside the process does not give the memory back: the ONNX runtime keeps
 * what it allocated after its session is released (measured under Bun and
 * Node alike), so the only release that frees it is a process exiting. The
 * server therefore runs the model in a child process it starts on the first
 * vector it needs, and stops after `LATTICE_EMBED_IDLE_SECONDS` without one;
 * the next vector starts it again (a few seconds, from the cached weights).
 *
 * The child is the same entry point with `EMBEDDER_ARG`, running whichever
 * provider the environment names, in-process as any command does. They speak
 * JSON over Bun's IPC channel; a failure crosses it with its retryable flag,
 * so the embed phase classifies it as it would have in-process. A child that
 * dies is forgotten and the next call starts another; the child exits when
 * its parent's channel closes, so a server that is killed leaves nothing.
 */

import { dirname } from "node:path";
import type { Subprocess } from "bun";
import { EmbeddingError } from "./errors.js";
import { IdleHeld } from "./idle.js";
import type { EmbeddingProvider } from "./provider.js";

/** The argument that makes the entry point serve as the embedder. */
export const EMBEDDER_ARG = "__embedder";

interface Request {
	id: number;
	kind: "passages" | "questions";
	texts: string[];
}

type Reply =
	| { id: number; vectors: number[][] }
	| { id: number; error: string; retryable?: boolean };

interface Pending {
	resolve: (vectors: Float32Array[]) => void;
	reject: (error: Error) => void;
}

/** A running child, and the requests it has not answered yet. */
interface Child {
	process: Subprocess;
	pending: Map<number, Pending>;
}

export interface ChildProviderOptions {
	/** The space the child's provider embeds into, as selection resolved it. */
	model: string;
	dim: number;
	source: string;
	/** The environment the child runs with; it names the provider it runs. */
	env: Record<string, string | undefined>;
	/** Milliseconds without a vector before the child is stopped. */
	idleMs: number;
	/** The entry point to start; defaults to this process's own. */
	entry?: string;
}

export class ChildProvider implements EmbeddingProvider {
	readonly model: string;
	readonly dim: number;
	readonly source: string;
	private readonly options: ChildProviderOptions;
	private readonly child: IdleHeld<Child>;
	/** The child now running, if any. */
	private running?: Child;
	private nextId = 1;

	constructor(options: ChildProviderOptions) {
		this.options = options;
		this.model = options.model;
		this.dim = options.dim;
		this.source = options.source;
		this.child = new IdleHeld({
			load: async () => this.start(),
			release: (child) => this.stop(child),
			idleMs: options.idleMs,
		});
	}

	/** The child's process id while one runs: for tests and diagnosis. */
	get pid(): number | undefined {
		return this.running?.process.pid;
	}

	embed(texts: string[]): Promise<Float32Array[]> {
		return this.ask("passages", texts);
	}

	embedQuery(texts: string[]): Promise<Float32Array[]> {
		return this.ask("questions", texts);
	}

	/** Stop the child now; the next call starts another. */
	close(): Promise<void> {
		return this.child.release();
	}

	/**
	 * Ask the running child, starting one if none runs. A child that goes away
	 * before answering (it died, or was stopped as it was asked) is not the
	 * text's fault, so the request is sent once more to a fresh child: without
	 * that, a write landing just then would keep a passage with no vector until
	 * someone ran `lattice embed`. A second child going the same way fails the
	 * request as retryable.
	 */
	private async ask(
		kind: Request["kind"],
		texts: string[],
	): Promise<Float32Array[]> {
		if (texts.length === 0) {
			return [];
		}
		try {
			return await this.once(kind, texts);
		} catch (error) {
			if (!(error instanceof ChildGone)) {
				throw error;
			}
			return this.once(kind, texts);
		}
	}

	private once(
		kind: Request["kind"],
		texts: string[],
	): Promise<Float32Array[]> {
		return this.child.use(
			(child) =>
				new Promise<Float32Array[]>((resolve, reject) => {
					const id = this.nextId++;
					child.pending.set(id, { resolve, reject });
					try {
						child.process.send({ id, kind, texts } satisfies Request);
					} catch (error) {
						child.pending.delete(id);
						// Its exit may not have been heard yet: forget it now, so
						// the next attempt starts a new one.
						this.child.discard(child);
						reject(new ChildGone(error));
					}
				}),
		);
	}

	private start(): Child {
		const entry = this.options.entry ?? Bun.main;
		const pending = new Map<number, Pending>();
		const env = Object.fromEntries(
			Object.entries(this.options.env).filter(
				(entry): entry is [string, string] => entry[1] !== undefined,
			),
		);
		const child: Child = {
			pending,
			process: Bun.spawn({
				// No project's .env or bunfig.toml: started from the entry's own
				// folder, without an env file, with the server's environment.
				cmd: [process.execPath, "--no-env-file", entry, EMBEDDER_ARG],
				cwd: dirname(entry),
				env,
				stdio: ["ignore", "ignore", "inherit"],
				serialization: "json",
				ipc: (message: Reply) => {
					const waiting = pending.get(message.id);
					if (waiting === undefined) {
						return;
					}
					pending.delete(message.id);
					if ("vectors" in message) {
						waiting.resolve(
							message.vectors.map((row) => Float32Array.from(row)),
						);
					} else if (message.retryable === undefined) {
						waiting.reject(new Error(message.error));
					} else {
						waiting.reject(
							new EmbeddingError(message.error, message.retryable),
						);
					}
				},
				onExit: (_process, code, signal) => {
					if (this.running === child) {
						this.running = undefined;
					}
					this.child.discard(child);
					const error = new ChildGone(
						`the embedding process ended (${signal ?? `exit ${code}`})`,
					);
					for (const waiting of pending.values()) {
						waiting.reject(error);
					}
					pending.clear();
				},
			}),
		};
		// The child must never keep a command or a server from exiting.
		child.process.unref();
		this.running = child;
		return child;
	}

	private async stop(child: Child): Promise<void> {
		if (this.running === child) {
			this.running = undefined;
		}
		child.process.kill();
		await child.process.exited;
	}
}

/** A child that went away mid-request: worth another try, which starts a new one. */
class ChildGone extends EmbeddingError {
	constructor(cause: unknown) {
		const message = cause instanceof Error ? cause.message : String(cause);
		super(`Embedding failed: ${message}`, true);
	}
}

/**
 * The child's side: answer each request with the provider the environment
 * names, in order, until the parent goes away.
 */
export async function serveEmbedder(
	env: Record<string, string | undefined>,
): Promise<never> {
	const { selectProvider } = await import("./provider.js");
	const send = (reply: Reply) => process.send?.(reply);
	let provider: EmbeddingProvider | undefined;
	let queue = Promise.resolve();
	// For tests: a child slow enough to be stopped while it is answering.
	const delay = Number(env.LATTICE_EMBEDDER_DELAY_MS) || 0;

	process.on("disconnect", () => process.exit(0));
	process.on("message", (message: Request) => {
		queue = queue.then(async () => {
			try {
				if (delay > 0) {
					await new Promise((done) => setTimeout(done, delay));
				}
				provider ??= selectProvider(env);
				const vectors =
					message.kind === "questions"
						? await provider.embedQuery(message.texts)
						: await provider.embed(message.texts);
				send({
					id: message.id,
					vectors: vectors.map((row) => Array.from(row)),
				});
			} catch (error) {
				send({
					id: message.id,
					error: error instanceof Error ? error.message : String(error),
					retryable:
						error instanceof EmbeddingError ? error.retryable : undefined,
				});
			}
		});
	});

	return new Promise<never>(() => {});
}
