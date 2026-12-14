# 5. A session's server runs its embedding model in a child process that stops when idle

Status: accepted, 2026-12-12 (commit 1384540, with the retry in its second part). Recorded after the fact from the commit's own measurements.

## Context

Every agent session starts its own `lattice mcp` server, and a server lives as long as its session. Each one held the embedding model (about 400 MB) from its first question or write until the session ended, so several sessions open at once held several copies. Releasing the model inside the process does not return the memory: the ONNX runtime keeps what it took, measured under both Bun and Node (the footprint was unchanged after release and grew on reload).

## Decision

A server starts the model in a child process (the same entry point, started with `__embedder`) on the first vector it needs, and stops it after `LATTICE_EMBED_IDLE_SECONDS` without one (default 600); the next vector starts another. Failures cross the process boundary with their retryable flag. A child that dies before answering is replaced, and the request is asked again in the new child once; a second death fails it as retryable. The child exits when the server's channel closes. Commands that run and exit (`embed`, `import`, `search`) still embed in their own process, and `LATTICE_EMBED_IDLE_SECONDS=0` keeps the model in the server's own process for good. The `openai` provider is a request, so a server never starts a child for it.

Measured on a copy of a real store: an idle server is back to about 70 MB with no child, against about 420 MB before.

## Consequences

- The first question after an idle spell takes about 330 ms instead of about 30, while the child starts.
- One more process per active session, and a failure mode (a child that dies) that the retry and the retryable flag cover.
- The choice is bounded by what the runtime can do: if a future runtime releases model memory, the child process can go.

## Alternatives considered

Releasing the model in place when idle: tried, and measured not to help. A single shared model server for all sessions: would reintroduce the daemon that ADR 0004 declined.
