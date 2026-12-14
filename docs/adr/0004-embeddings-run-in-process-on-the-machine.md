# 4. Embeddings are made on the machine, in process, behind a provider seam

Status: accepted, 2026-09-20 (commit b5ef82f). Recorded after the fact; the hosted provider (commit 9a0d383, 2026-12-12) is recorded here as an addition to it.

## Context

Meaning search needs a vector for every passage and every question. Lattice 1 asked a hosted API for them, which meant an account, a key, a network and every note's text leaving the machine. Lattice is a tool that every agent session starts and that holds a person's research, so none of those is a safe default.

## Decision

The default `local` provider runs a real ONNX model (nomic-embed-text-v1.5, kept at 512 of its 768 dimensions, truncated and re-normalised, which only a model trained for that is allowed) inside the process that needs a vector, from weights downloaded once into the Lattice home. No daemon, no API key, no network after the first download. Every provider sits behind one interface (`EmbeddingProvider`):

- `local`, the default.
- `hash`, deterministic, 512 dimensions from a hash of the text, needing no model. The test suite runs on it, so no test needs a model on disk; one end-to-end test runs the real model only when asked.
- `openai`, added 2026-12-12: an OpenAI-compatible endpoint, opt-in, with its key held in a named environment variable and never in a message. It is a request, so the passages leave the machine for the endpoint the person named; the README says exactly what leaves.

A vector belongs to a **vector space**, a model and width together, recorded in the store, not inferred. A configured model that is not the store's refuses to embed or search, naming both and the one command that proceeds (`lattice embed --reembed`), which writes the new vectors beside the old and swaps the pointer in one transaction only when the new set is complete, so an interrupted re-embed still answers on the old vectors. A model name is normalised first, so a prefix, a registry host or a tag is not a model change.

## Consequences

- The first `lattice init` downloads about 145 MB, and a process that embeds holds the model in memory (ADR 0005 is how a long-lived server avoids carrying it).
- An embedding failure never fails a write: the note lands, is found by keyword, and `lattice embed` finishes the vectors later.
- Moving to a better model is a supported operation with a safe path, not a rebuild. The 2026-12-13 measurement found the larger model not worth it (ADR 0002).

## Alternatives considered

A hosted embedding API only (what Lattice 1 had): rejected for the key, the network and the text leaving the machine; kept as an opt-in provider because some people would choose it. A local model server beside Lattice: rejected: the commit's own terms are "no daemon, no API key".
