# Decisions

One file per decision, numbered in the order they were recorded. What a decision is, and when one is written, is in `docs/agents/domain.md`. Terms are used as `CONTEXT.md` defines them.

Status says when a decision was made and the commit that made it. ADRs 0002 to 0008 were written after the fact (the work was done first); each says which of its reasons are read from history rather than from a note made at the time.

| ADR | Decision |
|---|---|
| [0001](0001-notes-live-in-a-store.md) | Notes live in one SQLite store reached through an MCP server, not in files |
| [0002](0002-recall-ranks-by-match-alone.md) | Recall ranks a passage by how well it matches and nothing else; graph retrieval, a larger model and a reranker measured and not turned on |
| [0003](0003-search-is-fts5-and-a-cosine-scan.md) | Search is SQLite FTS5 and a cosine scan, fused by rank, with no vector index |
| [0004](0004-embeddings-run-in-process-on-the-machine.md) | Embeddings are made on the machine, in process, behind a provider seam |
| [0005](0005-a-servers-model-runs-in-a-child-process-that-stops-when-idle.md) | A session's server runs its embedding model in a child process that stops when idle |
| [0006](0006-a-section-is-the-unit-of-checking.md) | A section is the unit of checking, and what an agent writes counts at once but unchecked |
| [0007](0007-snapshots-and-the-copy-off-the-machine.md) | The store is snapshotted daily and copied to another machine whole or not at all |
| [0008](0008-links-are-what-an-author-wrote.md) | A link is only what an author wrote, and search follows links one hop |
