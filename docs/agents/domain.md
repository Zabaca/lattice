# Domain docs

How to use Lattice's domain documentation when exploring or changing the code.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root: the glossary. Lattice is a single-context repo; there is no `CONTEXT-MAP.md`. (The `domain-modeling` skill's own text calls this file `GLOSSARY.md`; here it is `CONTEXT.md`, as in the rest of our repos.)
- **`docs/adr/`**: read the ADRs that touch the area you are about to work in (`docs/adr/README.md` is the index). They hold the decisions and their reasons, including what was measured and rejected. `CLAUDE.md` holds how the code is laid out and how to check a change; `README.md` holds how to run and use Lattice.

## Use the glossary's vocabulary

When your output names a domain concept (a tool's description, a test name, a commit message, a doc), use the term as `CONTEXT.md` defines it, and none of the words it lists under _Avoid_. "Concept" is the clearest trap: in prose a note is a **note**, and **concept** is only the store's internal name for one.

A concept you need that the glossary lacks is a signal: either you are inventing language the project does not use (reconsider), or there is a real gap (add the term to `CONTEXT.md` in the same change). Keep the glossary to the domain: what a term means, not how the code does it (that is `CLAUDE.md`).

## Record decisions as ADRs

A change that makes or reverses a decision gets an ADR in `docs/adr/`, numbered after the last one, when all three hold: it is hard to reverse, a reader would be surprised without the reason, and there were real alternatives. The `domain-modeling` skill (`.claude/skills/domain-modeling`) says how to judge that and how to write one. Here an ADR has a title that states the decision, a `Status:` line with the date it was decided and the commit, a Context and Decision, then `## Consequences`, and `## Alternatives considered` when a rejected option is worth remembering. Add it to the index in `docs/adr/README.md`.

A measured decision records the numbers and the question set they came from, so the next person does not repeat the measurement. A change to a decision already recorded amends that ADR with a dated paragraph instead of writing a second one, unless it replaces the decision: then the new ADR says which it supersedes and the old one's status says superseded.

An ADR written after the fact says so in its status, and says which of its reasons are read from history rather than from a note made at the time. `CLAUDE.md` points to the ADR rather than repeating it.

## Flag ADR conflicts

If your output contradicts an ADR, say so explicitly rather than silently overriding it:

> _Contradicts ADR 0002 (recall ranks by match alone), but worth reopening because..._

## This repository is public

Nothing in the glossary, an ADR or any doc names a real person, client, company, private host or private record. Say "the owner" or "a person", and name a machine by its role ("another machine"), not its address.
