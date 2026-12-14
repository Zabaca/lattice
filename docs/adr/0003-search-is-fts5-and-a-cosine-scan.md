# 3. Search is SQLite FTS5 and a cosine scan, fused by rank, with no vector index

Status: accepted, 2026-09-20 (the SQLite rewrite, commit fa6c301; hybrid search, commit b3b9ba0). Recorded after the fact. The reasons below come from the commits, the code's own comments and the history of the engine it replaced, not from a note made at the time.

## Context

Lattice 1 stored its index in DuckDB with a vector-similarity extension (an HNSW index), embedded through a hosted API, and was built on a framework with a graph database design beside it. Its history shows what that cost: an index that returned NULL similarity scores for recently written documents under `ORDER BY ... LIMIT` (the extension's persistence was experimental, 2025-12-21, commit 9db2afe), nine duplicate indexes taking about 9 GB when one was meant (commit cd3ae6d), and a server to run. Lattice 2 started over.

## Decision

Everything lives in one embedded SQLite file, and search is two legs over one filtered set of passages:

- **Keyword**: an FTS5 table over the passages, ranked by BM25.
- **Meaning**: a cosine scan over the stored passage vectors. There is no vector index and no extension: every question reads the candidate vectors.

The two orders are fused by reciprocal rank fusion, because a BM25 score and a cosine are not comparable quantities and only the order each produced is used. A similarity below 0.25 is treated as noise and never enters the fusion, which is also why the deterministic `hash` provider used in tests leaves ranking exactly as keyword search made it. The caller does not choose a mode: an exact identifier and a paraphrase sharing no words with its note are both answered by one query.

## Consequences

- No index to build, corrupt, rebuild or keep in step; vectors are rows, so a write keeps the vector of any passage whose text did not change and a model change is a row-level move (ADR 0004).
- A question costs time in proportion to the number of passages. At the store's size (about 8,000 passages at 512 dimensions) recall answered in about 70 ms median, including embedding the question, in the 2026-12-13 measurement (ADR 0002). A store several orders of magnitude larger would need an index, and this ADR would be revisited then.
- The store is a single file a person can open with ordinary SQLite tools; `lattice sql` opens it read-only.

## Alternatives considered

An approximate-nearest-neighbour index (HNSW) in an extension, as Lattice 1 had. Rejected for the failures above, and because at this size the scan is fast enough to make the index's cost pure risk.
