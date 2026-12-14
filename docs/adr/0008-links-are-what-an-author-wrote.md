# 8. A link is only what an author wrote, and search follows links one hop

Status: accepted, 2026-09-21 (commit 92a89da, removing folder siblings from the graph; one-hop expansion from commit b3b9ba0, 2026-09-20). Recorded after the fact.

## Context

Hybrid search finds the passages that match. Some of what a question needs sits in notes that match poorly but that the matching note points at. The first expansion followed both the links an author wrote and notes in the same folder. A folder is filing, not meaning: a note's type decides its folder, so "siblings" are notes of the same kind, not notes about the same thing.

## Decision

The graph is links and backlinks that an author wrote: markdown links and wikilinks in a note's text, and `sources` entries that name another note. Links inside fenced code blocks and links to web addresses are not edges. Sharing a folder is not a relation, in search or in `lattice rels`.

After fusion, the top answers are expanded one hop over those links in both directions. The neighbours are deduplicated against the answers, capped (three by default for `lattice search`, two after the passages in `recall`), and always ranked below the weakest direct answer, so a neighbour is a lead and never an answer. Each is marked with the link that led to it.

A link whose target is not a note is kept as an unresolved link, standing for knowledge not written yet. Every write re-resolves the links around the note it touched, so creating the missing note repairs the edge, and archiving or renaming one is followed through the old names.

## Consequences

- The graph is exactly as good as what authors link; notes that should be related but are not linked do not lead to each other. `stats` lists the most wanted unresolved links so the gaps can be written.
- A web address cited as a source is kept as a citation and creates no edge, so two notes resting on the same article share nothing traversable (the known gap in `PROBLEMS.md`).
- A graph built from embeddings, as opposed to authored links, was measured and not adopted (ADR 0002).

## Alternatives considered

Including folder siblings (the first build): dropped as noted above. Following links more than one hop: not built; expansion is one hop, and the cap limits how many neighbours come back, not how far they are.
