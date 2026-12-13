/**
 * Handing a provider its passages a call at a time.
 *
 * A local model takes one passage per call, as it always has. A provider that
 * declares a `batchSize` (a remote endpoint, where a call is a round trip)
 * takes that many, and the callers that have a backlog or a note's worth of
 * passages go through here so they neither pay a round trip per passage nor
 * lose the per-passage outcome they record.
 *
 * Two rules keep a batch from costing more than the passages alone would:
 * a batch the provider refuses for good (not retryable) is retried one passage
 * at a time, so one bad passage does not take its neighbours with it; and once
 * a batch fails in a way that may pass (the endpoint is down), the rest are
 * not tried, because each try would wait out its own retries to learn the same
 * thing. They all carry the same error and stay in the backlog for `embed`.
 */

import { EmbeddingError } from "./errors.js";
import type { EmbeddingProvider } from "./provider.js";

/** One passage's outcome. */
export type Embedded = { vector: Float32Array } | { error: unknown };

/** Outcomes for `texts[start .. start + results.length)`. */
export interface Group {
	start: number;
	results: Embedded[];
}

export async function* embedGroups(
	provider: EmbeddingProvider,
	texts: string[],
): AsyncGenerator<Group> {
	const size = Math.max(1, provider.batchSize ?? 1);
	let stopped: { error: unknown } | undefined;

	for (let start = 0; start < texts.length; start += size) {
		const group = texts.slice(start, start + size);
		if (stopped !== undefined) {
			yield { start, results: group.map(() => stopped as Embedded) };
			continue;
		}
		if (group.length === 1) {
			const [only] = await attempt(provider, group);
			yield { start, results: [only] };
			continue;
		}
		const results = await attempt(provider, group);
		if (results.length === group.length && "error" in results[0]) {
			const error = results[0].error;
			if (mayPass(error)) {
				stopped = { error };
			} else {
				// Refused for good: find the passage it is about.
				const singly: Embedded[] = [];
				for (const text of group) {
					singly.push(...(await attempt(provider, [text])));
				}
				yield { start, results: singly };
				continue;
			}
		}
		yield { start, results };
	}
}

/** Whether another try, later, could succeed. An unclassified failure may. */
function mayPass(error: unknown): boolean {
	return !(error instanceof EmbeddingError) || error.retryable;
}

/** The provider's answer for these texts, or the one error repeated for each. */
async function attempt(
	provider: EmbeddingProvider,
	texts: string[],
): Promise<Embedded[]> {
	try {
		const vectors = await provider.embed(texts);
		if (vectors.length !== texts.length) {
			throw new EmbeddingError(
				`The provider returned ${vectors.length} vectors for ${texts.length} passages.`,
				true,
			);
		}
		return texts.map((_, i) => ({ vector: vectors[i] }));
	} catch (error) {
		return texts.map(() => ({ error }));
	}
}
