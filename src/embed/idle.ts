/**
 * Something expensive to hold, loaded when first used and let go when it has
 * sat unused for a while.
 *
 * The embedding model's process is the case (`child.ts`): a few hundred MB for
 * each session's server once it has embedded anything, and a machine running
 * ten sessions that each asked once would hold ten copies for as long as the
 * sessions stay open. Letting it go after a quiet spell costs one reload (a
 * few seconds, from disk) on the next question, and only for a session that
 * was idle anyway.
 *
 * It is never let go while a use is in flight, the timer never keeps a process
 * alive, and a failed load leaves nothing held, so the next use tries again.
 */

/** How long a model may sit unused before it is let go, unless configured. */
export const DEFAULT_IDLE_SECONDS = 600;

export interface IdleOptions<T> {
	load: () => Promise<T>;
	/** Free what `load` made. Its failure is ignored: the value is gone either way. */
	release: (value: T) => Promise<unknown> | unknown;
	/** Milliseconds unused before `release`; 0 or less keeps it for good. */
	idleMs: number;
}

export class IdleHeld<T> {
	private held?: Promise<T>;
	/** What `held` resolved to, once it has. */
	private value?: T;
	private active = 0;
	private timer?: ReturnType<typeof setTimeout>;

	constructor(private readonly options: IdleOptions<T>) {}

	/** Whether a value is loaded, or loading, right now. */
	get loaded(): boolean {
		return this.held !== undefined;
	}

	/** Run `work` with the value, loading it first if it is not held. */
	async use<R>(work: (value: T) => Promise<R>): Promise<R> {
		this.active++;
		this.cancel();
		try {
			return await work(await this.get());
		} finally {
			this.active--;
			if (this.active === 0) {
				this.schedule();
			}
		}
	}

	/** Let the value go now, unless something is using it. */
	async release(): Promise<void> {
		this.cancel();
		if (this.active > 0 || this.held === undefined) {
			return;
		}
		const held = this.held;
		this.held = undefined;
		this.value = undefined;
		try {
			await this.options.release(await held);
		} catch {
			// A failed load holds nothing; a failed release is still let go.
		}
	}

	/**
	 * Forget the value without releasing it, because it is already gone (the
	 * process holding it exited). The next use loads a new one.
	 */
	discard(value: T): void {
		if (this.value === value) {
			this.cancel();
			this.held = undefined;
			this.value = undefined;
		}
	}

	private get(): Promise<T> {
		this.held ??= this.options.load().then(
			(value) => {
				this.value = value;
				return value;
			},
			(error: unknown) => {
				this.held = undefined;
				throw error;
			},
		);
		return this.held;
	}

	private schedule(): void {
		if (this.options.idleMs <= 0 || this.held === undefined) {
			return;
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.release();
		}, this.options.idleMs);
		this.timer.unref?.();
	}

	private cancel(): void {
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}
}

/**
 * `LATTICE_EMBED_IDLE_SECONDS` in milliseconds: how long the model is kept
 * unused. 0 keeps it loaded for the life of the process. Anything that is not
 * a whole number of seconds is an error, like every other setting.
 */
export function resolveIdleMs(env: Record<string, string | undefined>): number {
	const raw = env.LATTICE_EMBED_IDLE_SECONDS?.trim();
	if (!raw) {
		return DEFAULT_IDLE_SECONDS * 1000;
	}
	if (!/^\d+$/.test(raw)) {
		throw new Error(
			`LATTICE_EMBED_IDLE_SECONDS must be a whole number of seconds (0 keeps the model loaded), got ${raw}`,
		);
	}
	return Number.parseInt(raw, 10) * 1000;
}
