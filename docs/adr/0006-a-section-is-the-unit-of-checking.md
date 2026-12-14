# 6. A section is the unit of checking, and what an agent writes counts at once but unchecked

Status: accepted, 2026-11-01 (sections and their checked mark, commit 850511e; guards, commit 252ad7d); amended 2026-12-12 (the tools name no one, commit 7793f91). Recorded after the fact. ADR 0001 records the rejected alternative; this one records what was built in its place.

## Context

Agents write to the store, and what an agent writes may be wrong. Someone has to be able to tell which text a person has looked at and which an agent has only asserted. A note can be long and hold findings from many sessions, so one mark per note would be cleared by the first agent that appended anything.

## Decision

A note is an ordered list of sections, each with its own id (given once, never reused), its own version and its own checked state: `unchecked`, `agent` or `human`.

- A write counts at once and shows **unchecked** until someone confirms it. A later write to a section unchecks it. A note has no checked state of its own.
- `confirm` marks sections checked and must name the version of each that was read, so a section rewritten since is not taken for the text that was checked.
- A section is **human** only on a person's own words (`human_said`). An agent cannot pass itself off as a person: `by` values that claim one (`human`, `person`, `user`, `owner`) are refused, and `confirm` refuses a field it does not take rather than dropping it, so a person's words under another name never land as an agent's check.
- The tools name no one. An earlier build named one person in the tool's parameter, the label and the count; before 3.0 these became generic (`human_said`, `human`) with no migration, because whether a section is checked, and by whom, was always the stored `trust` value and nothing read the name back.
- Recall and `read_note` report the mark on every passage and section, so a reader sees it where the text is.

## Consequences

- An agent's findings are usable immediately and visibly provisional; nothing waits for review to be searchable.
- Two sessions writing different sections of one note both keep their work; the guards on a section's version decide who is refused when they collide (the rules are in `CLAUDE.md`, "Writing").
- Because the check is per section, a long note can be partly confirmed, and an edit unchecks only the section it touched.

## Alternatives considered

Notes kept as one text each, changed by quoting, with one checked mark per note: fewer ideas for an agent to hold, but every agent write unchecks the whole note and a long note can only be read whole. Rejected (ADR 0001).
