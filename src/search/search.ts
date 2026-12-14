/**
 * Hybrid search over chunks.
 *
 * Two legs run over the same filtered candidate set. The keyword leg is the
 * full-text index over chunk headings and bodies, ranked by BM25, with the
 * notes whose title matches but whose text does not coming after them (titles
 * are frontmatter and so are not in the full-text index at all). The semantic
 * leg is a cosine scan over the stored chunk vectors. Neither leg's scores
 * are comparable with the other's, so the two are fused by rank rather than
 * by value, and a passage either leg ranked highly survives.
 *
 * Nothing else moves a passage: not how old its note is, not who wrote it.
 * Those are reported with the answer for the reader to weigh, never taken off
 * its score.
 *
 * Results are grouped so no single long document can fill the page. A
 * configured reranker then reads the top of that list against the query and
 * reorders it, before expansion adds neighbours below.
 */

import type { Database } from "bun:sqlite";
import type { Reranker } from "../rerank/provider.js";
import { expand } from "./expand.js";
import { conceptFilters, type SearchFilters } from "./filters.js";
import { reciprocalRankFusion } from "./fuse.js";
import {
	buildMatchExpression,
	extractTerms,
	type MatchMode,
	termCoverage,
} from "./query.js";
import { type RerankInfo, type RerankInput, rerankStage } from "./rerank.js";
import {
	type CandidateRow,
	CHUNK_COLUMNS,
	CONCEPT_COLUMNS,
	chunkRows,
	isStale,
	type SearchChunk,
	type SearchHit,
	snippetOf,
} from "./rows.js";
import {
	conceptSimilarities,
	hasEmbeddings,
	type SemanticInput,
	vectorCandidates,
} from "./vector.js";

export type { SearchFilters } from "./filters.js";
export type { RerankInfo } from "./rerank.js";
export type { SearchChunk, SearchHit } from "./rows.js";

/** BM25 column weights, in the order `chunks_fts` declares: heading_path, content. */
const BM25_HEADING = 5;
const BM25_CONTENT = 1;
/** Rows pulled from one full-text pass before grouping. */
const CANDIDATE_LIMIT = 500;
/** Passages the semantic leg contributes to the fusion. */
const VECTOR_LIMIT = 200;
/**
 * Passages one concept may contribute to that window, as a multiple of what
 * it can end up showing. Without this a single long document matching in
 * hundreds of places would fill the window and starve every other concept
 * before the grouping below ever ran.
 */
const CANDIDATES_PER_CONCEPT = 4;

export interface SearchOptions extends SearchFilters {
	query: string;
	/** Maximum concepts returned. */
	limit: number;
	/** Maximum chunks shown per concept. */
	chunksPerConcept: number;
	/** The instant staleness is judged against, as epoch milliseconds. */
	asOf: number;
	/** The embedded query, when there is one. */
	semantic?: SemanticInput;
	/** Why there is no embedded query, when there is not. */
	semanticUnavailable?: string;
	/** Neighbours of the top hits to add below them. Zero turns expansion off. */
	expand: number;
	/** The reranker to read the shortlist with, when one is configured. */
	reranker?: Reranker;
	/** How deep into the fused ranking the reranker reads; at least `limit`. */
	candidates: number;
}

export interface SearchResult {
	/** The terms the query was reduced to; empty when it held no searchable text. */
	terms: string[];
	/** Which keyword pass produced candidates, or undefined when none did. */
	mode?: MatchMode;
	/** True when the semantic leg could not run at all, so this is keyword-only. */
	degraded: boolean;
	/** Why, when it is degraded. */
	degradedReason?: string;
	/** True when a reranker reordered the direct hits. */
	reranked: boolean;
	/** What did the reranking, when something did. */
	rerank: RerankInfo | null;
	/** Why a configured reranker did not run, when it did not. */
	rerankReason?: string;
	/** Direct hits first, then whatever expansion reached from them. */
	hits: SearchHit[];
}

export async function search(
	db: Database,
	options: SearchOptions,
): Promise<SearchResult> {
	const terms = extractTerms(options.query);
	const semantic = usableSemantic(db, options);

	const keyword = keywordLeg(db, terms, options);
	const vector =
		semantic.input === undefined
			? []
			: vectorCandidates(db, semantic.input, options, VECTOR_LIMIT);

	const rows = collectRows(db, keyword.rows, vector);
	if (rows.size === 0) {
		return {
			terms,
			mode: keyword.mode,
			degraded: semantic.degraded,
			degradedReason: semantic.reason,
			reranked: false,
			rerank: null,
			hits: [],
		};
	}

	const scored = reciprocalRankFusion([
		keyword.ranking,
		vector.map((candidate) => candidate.chunkId),
	]);
	const candidates = group(rows, scored, options);
	const { ordered, rerank, rerankReason } = await rerankStage(
		options.reranker,
		options.query,
		candidates,
		options.limit,
	);

	return {
		terms,
		mode: keyword.mode,
		degraded: semantic.degraded,
		degradedReason: semantic.reason,
		reranked: rerank !== null,
		rerank,
		rerankReason,
		hits: [
			...ordered.map((entry) => entry.hit),
			...expand(
				db,
				ordered.map((entry) => entry.hit),
				ordered.map((entry) => entry.conceptId),
				{ ...options, semantic: semantic.input },
			),
		],
	};
}

/** How far down the fused ranking is worth keeping: the page, or the reranker's pool. */
function shortlistSize(options: SearchOptions): number {
	return options.reranker === undefined
		? options.limit
		: Math.max(options.candidates, options.limit);
}

/**
 * The same question asked of documents instead of passages.
 *
 * "Which document is about this" is a different question from "which passage
 * answers this", and the index holds a different signal for it: the concept
 * vector, built from what a document calls itself and says it is about. Here
 * that vector is a ranked leg in its own right — which is exactly what it is
 * never allowed to be in passage search, where it can only settle ties.
 *
 * The keyword leg is the same one, read at document level: a document's
 * keyword standing is that of its best passage.
 */
export async function searchConcepts(
	db: Database,
	options: SearchOptions,
): Promise<SearchResult> {
	const terms = extractTerms(options.query);
	const semantic = usableSemantic(db, options);
	const keyword = keywordLeg(db, terms, options);

	// A document stands where its best passage stands.
	const conceptOfChunk = new Map(
		keyword.rows.map((row) => [row.chunk_id, row.concept_id]),
	);
	const keywordRanking = [
		...new Set(
			keyword.ranking.map((chunkId) => conceptOfChunk.get(chunkId) as number),
		),
	];

	const similarities =
		semantic.input === undefined
			? new Map<number, number>()
			: conceptSimilarities(db, semantic.input, options);

	const fused = reciprocalRankFusion([
		keywordRanking,
		byDescendingScore(similarities),
	]);

	const rows = conceptRows(db, [...fused.keys()]);
	const direct: RerankInput[] = [];
	for (const [conceptId, fusedScore] of fused) {
		const row = rows.get(conceptId);
		if (row === undefined) {
			continue;
		}
		direct.push({
			conceptId,
			// A document, to the reranker, is what it calls itself, what it
			// says it is about, and how it opens.
			text: joinText([row.title, row.description, row.opening]),
			hit: {
				path: row.path,
				identifier: row.identifier,
				title: row.title,
				type: row.type,
				status: row.status,
				trust: row.trust,
				staleAfter: row.stale_after,
				stale: isStale(row.stale_after, options.asOf),
				score: fusedScore,
				chunks: [],
			},
		});
	}

	direct.sort(
		(a, b) => b.hit.score - a.hit.score || (a.hit.path < b.hit.path ? -1 : 1),
	);
	const { ordered, rerank, rerankReason } = await rerankStage(
		options.reranker,
		options.query,
		direct.slice(0, shortlistSize(options)),
		options.limit,
	);

	// A neighbour is a document here too, so it arrives without its passage.
	const expanded = expand(
		db,
		ordered.map((entry) => entry.hit),
		ordered.map((entry) => entry.conceptId),
		{ ...options, semantic: semantic.input },
	).map((hit) => ({ ...hit, chunks: [] }));

	return {
		terms,
		mode: keyword.mode,
		degraded: semantic.degraded,
		degradedReason: semantic.reason,
		reranked: rerank !== null,
		rerank,
		rerankReason,
		hits: [...ordered.map((entry) => entry.hit), ...expanded],
	};
}

/** Non-empty parts as paragraphs. */
function joinText(parts: (string | null | undefined)[]): string {
	return parts
		.filter((part): part is string => typeof part === "string")
		.map((part) => part.trim())
		.filter((part) => part !== "")
		.join("\n\n");
}

/** Ids best first, by a score each of them has. */
function byDescendingScore(scores: Map<number, number>): number[] {
	return [...scores.entries()]
		.sort((a, b) => b[1] - a[1] || a[0] - b[0])
		.map(([id]) => id);
}

interface ConceptRow {
	id: number;
	path: string;
	identifier: string;
	title: string | null;
	type: string | null;
	status: string | null;
	trust: string;
	stale_after: string | null;
	description: string | null;
	/** The document's first passage, which is what a reranker reads of it. */
	opening: string | null;
}

function conceptRows(
	db: Database,
	conceptIds: number[],
): Map<number, ConceptRow> {
	if (conceptIds.length === 0) {
		return new Map();
	}
	const placeholders = conceptIds.map(() => "?").join(", ");
	const rows = db
		.query<ConceptRow, number[]>(
			`SELECT c.id, ${CONCEPT_COLUMNS}, c.description,
				(SELECT ch.content FROM chunks ch
					WHERE ch.concept_id = c.id AND ch.ordinal = 0) AS opening
			FROM concepts c WHERE c.id IN (${placeholders})`,
		)
		.all(...conceptIds);
	return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Whether the semantic leg can run, and what to tell the caller when it cannot.
 *
 * A model that embedded the query but never embedded the corpus is as useless
 * as no model at all, and a corpus embedded by a DIFFERENT model is worse than
 * useless — the numbers would be comparable only by accident. Both are
 * degradation, and both are said out loud.
 */
function usableSemantic(
	db: Database,
	options: SearchOptions,
): { input?: SemanticInput; degraded: boolean; reason?: string } {
	if (options.semantic === undefined) {
		return {
			degraded: true,
			reason:
				options.semanticUnavailable ?? "no embedding provider is available",
		};
	}
	if (!hasEmbeddings(db, options.semantic.model)) {
		return {
			degraded: true,
			reason: `nothing in the index is embedded with ${options.semantic.model}; run \`lattice embed\``,
		};
	}
	return { input: options.semantic, degraded: false };
}

interface KeywordLeg {
	rows: CandidateRow[];
	mode?: MatchMode;
	/** Chunk ids best first: BM25 matches, then notes only their title matched. */
	ranking: number[];
}

/**
 * The keyword leg: the precise pass, then the broad one.
 *
 * `all` is tried first because it is the precise answer; `any` is the retry
 * that turns a question with no exact answer into candidates.
 */
function keywordLeg(
	db: Database,
	terms: string[],
	options: SearchOptions,
): KeywordLeg {
	if (terms.length === 0) {
		return { rows: [], ranking: [] };
	}

	for (const mode of ["all", "any"] as const) {
		const rows = [
			...fullTextCandidates(db, terms, mode, options),
			...titleCandidates(db, terms, mode, options),
		];
		if (rows.length === 0) {
			continue;
		}

		const seen = new Set<number>();
		const unique: CandidateRow[] = [];
		for (const row of rows) {
			if (!seen.has(row.chunk_id)) {
				seen.add(row.chunk_id);
				unique.push(row);
			}
		}

		// BM25 is negative, and more negative means a better match. A row with
		// no BM25 came from the title alone.
		const text = unique
			.filter((row) => row.bm !== null)
			.sort(
				(a, b) =>
					(a.bm as number) - (b.bm as number) || a.chunk_id - b.chunk_id,
			);
		const titled = unique
			.filter((row) => row.bm === null)
			.map((row) => ({ row, coverage: termCoverage(terms, row.title) }))
			.sort(
				(a, b) => b.coverage - a.coverage || a.row.chunk_id - b.row.chunk_id,
			)
			.map(({ row }) => row);

		return {
			rows: unique,
			mode,
			ranking: [...text, ...titled].map((row) => row.chunk_id),
		};
	}

	return { rows: [], ranking: [] };
}

/**
 * Every candidate passage as a whole row.
 *
 * The keyword leg already carries its rows; the semantic leg carries only ids,
 * because its scan reads vectors and must not drag the corpus text through
 * memory. The handful of passages it chose are fetched here.
 */
function collectRows(
	db: Database,
	keywordRows: CandidateRow[],
	vector: { chunkId: number }[],
): Map<number, CandidateRow> {
	const rows = new Map<number, CandidateRow>();
	for (const row of keywordRows) {
		rows.set(row.chunk_id, row);
	}

	const missing = vector
		.map((candidate) => candidate.chunkId)
		.filter((chunkId) => !rows.has(chunkId));
	for (const row of chunkRows(db, missing)) {
		rows.set(row.chunk_id, row);
	}

	return rows;
}

function fullTextCandidates(
	db: Database,
	terms: string[],
	mode: MatchMode,
	options: SearchOptions,
): CandidateRow[] {
	const expression = buildMatchExpression(terms, mode);
	if (expression === undefined) {
		return [];
	}
	const filters = conceptFilters(options);

	const perConcept = Math.max(
		options.chunksPerConcept * CANDIDATES_PER_CONCEPT,
		CANDIDATES_PER_CONCEPT,
	);

	return db
		.query<CandidateRow, [string, ...string[], number, number]>(
			// Three layers, for one ordinary SQL reason: a window function's
			// result cannot be used in `WHERE`, and the cap on passages per
			// concept is exactly that. So the innermost query holds the MATCH
			// and computes `bm` once, the middle numbers the rows, and the
			// outer filters on that number. (`bm25()` itself is callable
			// inside a window clause; what it refuses is an aggregate.)
			`SELECT * FROM (
				SELECT *, row_number() OVER (
					PARTITION BY concept_id ORDER BY bm
				) AS rank_in_concept
				FROM (
					SELECT ${CHUNK_COLUMNS}, ${CONCEPT_COLUMNS},
						bm25(chunks_fts, ${BM25_HEADING}, ${BM25_CONTENT}) AS bm
					FROM chunks_fts
					JOIN chunks ch ON ch.id = chunks_fts.rowid
					JOIN concepts c ON c.id = ch.concept_id
					WHERE chunks_fts MATCH ?${filters.sql}
				)
			)
			WHERE rank_in_concept <= ?
			ORDER BY bm
			LIMIT ?`,
		)
		.all(expression, ...filters.values, perConcept, CANDIDATE_LIMIT);
}

/**
 * Concepts whose title matches, represented by their opening passage.
 *
 * Titles live in frontmatter and so are absent from the full-text index; a
 * document named after the thing being searched for would otherwise be
 * missed entirely when its body never repeats its own name.
 */
function titleCandidates(
	db: Database,
	terms: string[],
	mode: MatchMode,
	options: SearchOptions,
): CandidateRow[] {
	const filters = conceptFilters(options);
	const matches = terms.map(() => "instr(lower(c.title), ?) > 0");
	const joined = matches.join(mode === "all" ? " AND " : " OR ");

	return db
		.query<CandidateRow, [...string[], number]>(
			`SELECT ${CHUNK_COLUMNS}, ${CONCEPT_COLUMNS}, NULL AS bm
			FROM concepts c
			JOIN chunks ch ON ch.concept_id = c.id AND ch.ordinal = 0
			WHERE c.title IS NOT NULL AND (${joined})${filters.sql}
			LIMIT ?`,
		)
		.all(...terms, ...filters.values, CANDIDATE_LIMIT);
}

/**
 * Fold the scored passages into one entry per concept.
 *
 * A concept's score is its best passage's, so a document is ranked by the
 * strongest answer it holds rather than by how many times it repeats itself.
 *
 * Each entry also carries the text a reranker would read: the title and the
 * passages the page shows, in full rather than as snippets.
 */
function group(
	rows: Map<number, CandidateRow>,
	scores: Map<number, number>,
	options: SearchOptions,
): RerankInput[] {
	const terms = extractTerms(options.query);
	const hits = new Map<
		number,
		{ hit: SearchHit; passages: { chunk: SearchChunk; content: string }[] }
	>();

	for (const [chunkId, score] of scores) {
		const row = rows.get(chunkId);
		if (row === undefined || score <= 0) {
			continue;
		}

		const stale = isStale(row.stale_after, options.asOf);
		const passage = {
			content: row.content,
			chunk: {
				ordinal: row.ordinal,
				headingPath: row.heading_path ?? "",
				startLine: row.start_line,
				endLine: row.end_line,
				startChar: row.start_char,
				endChar: row.end_char,
				snippet: snippetOf(row.content, terms),
				score,
			},
		};

		const entry = hits.get(row.concept_id);
		if (entry === undefined) {
			hits.set(row.concept_id, {
				hit: {
					path: row.path,
					identifier: row.identifier,
					title: row.title,
					type: row.type,
					status: row.status,
					trust: row.trust,
					staleAfter: row.stale_after,
					stale,
					score,
					chunks: [],
				},
				passages: [passage],
			});
			continue;
		}
		entry.passages.push(passage);
		entry.hit.score = Math.max(entry.hit.score, score);
	}

	for (const entry of hits.values()) {
		entry.passages.sort((a, b) => byScoreThenOrdinal(a.chunk, b.chunk));
		entry.passages = entry.passages.slice(0, options.chunksPerConcept);
		entry.hit.chunks = entry.passages.map((passage) => passage.chunk);
	}

	return [...hits.entries()]
		.sort(
			([, a], [, b]) =>
				b.hit.score - a.hit.score || (a.hit.path < b.hit.path ? -1 : 1),
		)
		.slice(0, shortlistSize(options))
		.map(([conceptId, { hit, passages }]) => ({
			hit,
			conceptId,
			text: joinText([
				hit.title,
				...passages.map((passage) => passage.content),
			]),
		}));
}

function byScoreThenOrdinal(a: SearchChunk, b: SearchChunk): number {
	return b.score - a.score || a.ordinal - b.ordinal;
}
