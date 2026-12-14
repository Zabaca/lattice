# 2. Recall ranks a passage by how well it matches, and by nothing else

Status: accepted, 2026-12-13 (commit 10282fd, merged as 8e7682d). Backed by an experiment of the owner's eval repository, `2026-12-13-lattice-graph-retrieval` (not in this repository), run the same day on a copy of the real store.

## Context

Recall's ranking had grown three adjustments on top of keyword-plus-meaning fusion: a halving of the score of any note past its stale-after date (every Lattice 1 note carries one, in the past), a tiered keyword score (title match, then heading, then body), and a nudge from the note-level vector to break ties between passages. An experiment on the real store, 106 questions (59 about one passage, 47 about a topic), found that recall returned the passage a question needed in its default top 5 only 13.6% of the time, and **0 of 42** times for a question about a Lattice 1 note, where plain vector search over the same vectors found it 80 to 88% of the time in its top 10.

## Decision

A passage's rank is fused from two orders only: plain BM25 over the passages' headings and text (a heading word counts five times a body word), and cosine similarity to the question. Nothing about a note's age, status or checked state changes its score. A stale or old note comes back marked `stale` or `old`, and the reader weighs it. A note whose title matches but whose text does not comes after every text match. The note-level vector plays no part in passage search (it remains a leg of its own in `--concepts` mode, where the question is which note). Do not add a recency, trust or other factor without a measurement showing it helps.

Measured on the same 106 questions after the change: the needed passage in the top 5 rose from 13.6% to 72.9% (Lattice 1 notes 0% to 66.7%, newer notes 47.1% to 88.2%), and answers written from the top 5 were correct 0.898 of the time against 0.212. Taken separately on 59 questions, the stale halving alone hid every Lattice 1 note (67 to 76% once it was gone), the tiered keyword score cost about 20 points of hits against plain BM25, and the concept-vector tiebreak changed nothing on 106 questions.

## Consequences

- An old or stale note can outrank a newer one that matches less well. That is accepted: the marks are the reader's signal, and hiding knowledge by default cost more than showing it labelled.
- The ranking is simple enough to explain, and a future change has a baseline to beat: the numbers above, on a question set made from the store.

## Alternatives considered

The same experiment, run on the fixed ranking (Lattice at 8e7682d, 106 questions, bootstrap 95% intervals on paired differences), tried three additions. None is turned on.

- **A graph retrieval step** (an embedding-only nearest-neighbour graph with community detection, in the manner of GraphRAG Zero and G3RAG) added to or replacing plain top-k. It did worse everywhere: on topic questions at 50 passages it covered 5 to 7 points fewer of the answer's assertions than plain vector search, and on one-passage questions it put the needed passage in the top 10 15 to 22 points less often. Two further corpora shaped like the published ones (call transcripts, pull requests) gave no win either. Plain vector top-50 already reaches 81% of a topic's notes, so swapping relevant passages for representative ones mostly trades relevance away. The one-hop expansion over authored links (ADR 0008) is a different thing and stays.
- **A larger embedding model** (Qwen3-Embedding-8B in place of the default). On the fixed ranking it found the needed passage in the top 5 8.5 points more often (interval -1.7 to +18.6, so within noise); its earlier, larger gain was mostly the old ranking's damage. It costs 18.8 minutes to embed the store on a Mac's GPU, eight times the vector bytes, about 245 ms a question against 72 ms, and an 8B model does not fit the in-process embedder of ADR 0004.
- **The Jev reranker** (already built, off by default). It added 3.4 points at the top 5 (interval -5.1 to +11.9), about 215 ms median latency (445 ms at the 90th percentile), and sends the passages to a paid service.

Reopen any of these when the question set or the store changes enough that the same measurement could come out differently, and say what changed.
