# Lattice

A store of notes that agents ask before they research and write back to when they learn something. Lattice records and answers; it does not research and does not decide how an agent should. How the code does each thing is in `CLAUDE.md`; why it does it that way is in `docs/adr/`.

## Language

### Notes

**Store**:
The one SQLite database that holds every note, with the history of every change to them. It is the only copy: markdown files are made from it, never read back.
_Avoid_: Library, index, database (for the whole product), knowledge base

**Home**:
The folder Lattice keeps everything in: the store, its snapshots, exports, archives and cached models.

**Note**:
One piece of knowledge: a set of fields and an ordered list of sections. Every note has a **name** and a title.
_Avoid_: Document, page, file, entry, concept (see Concept)

**Name**:
A note's address: its type's folder and a slug, such as `research/some-subject`. A renamed note keeps answering to its **old names**.
_Avoid_: Path, id, identifier

**Field**:
A named value on a note: its type, title, description, tags, sources, status and stale-after date, plus any others it was written with.
_Avoid_: Metadata, frontmatter (a file's way of writing fields)

**Type**:
What kind of note it is (`Research`, `Topic`); it decides the folder in the note's name.

**Topic hub**:
A note of type `Topic` that gathers a subject's research notes and has a "Research" section for them.

**Section**:
A note's unit of text, running from a heading line to the next heading of any depth. It has an id that is given once and never reused, its own version, and its own checked state. The sections joined in order are the note's text exactly.
_Avoid_: Block, chunk, part

**Version**:
A count that rises with each change, kept on the note and on each section. A write that replaces something says which version it read, so work another session did in between is never overwritten unseen.

**Archived**:
Hidden from search and listings, but kept with its history; an archived note can be read and brought back.
_Avoid_: Deleted, removed

**Source**:
Where a note's knowledge came from: an address outside the store, or another note.

**Lattice 1, 2 and 3**:
The three generations. Lattice 1 was a library of markdown files with its own research method; Lattice 2 kept notes as markdown files with a search index; Lattice 3 is the store.

### Asking

**Recall**:
Asking the store what is already known, answered with passages and what a reader needs to weigh each one by: its note, its section, whether it is checked, whether it is old or stale, and whether search ran in full.
_Avoid_: Query (for the act), lookup

**Search**:
The ranking behind recall, without recall's marks. A person reaches it as `lattice search`.

**Passage**:
A slice of a section's text that search matches and returns. The unit search ranks.
_Avoid_: Chunk, snippet, excerpt

**Hybrid search**:
Keyword matching and meaning matching run over the same passages and fused by the order each puts them in, so an exact identifier and a paraphrase both find their answer.

**Degraded**:
Said of a search that answered by keyword alone because no vector could be made for the question, and told the reader so.

**Neighbour**:
A note reached from an answer through a link, returned below the direct answers as a lead and never as an answer.
_Avoid_: Related note, sibling (folders relate nothing)

**Old**:
A note from Lattice 1. It is ranked by how well it matches like any other and comes back marked old.
_Avoid_: Legacy, archived (a different thing)

**Stale**:
A note past its stale-after date. It is ranked by how well it matches and comes back marked stale, so the reader weighs it.
_Avoid_: Expired, outdated

**Concept**:
What the schema and the code call a note. A note's own vector, made from its title, description and tags, is its concept vector, used only when asking which note rather than which passage. In prose, say note.
_Avoid_: Using it for a note in documentation

**Reranker**:
An optional stage that reorders the best hits with a service's judgment of them. Off unless configured, and no part of default recall.

### Trust

**Checked**:
A section's standing: **unchecked** (an agent wrote it and nobody has confirmed it), **agent** (an agent confirmed it) or **human** (a person confirmed it on their own word). What an agent writes counts at once and shows unchecked; a later write to a section unchecks it. A note has no checked state of its own, only its sections do.
_Avoid_: Verified, trusted, reviewed, trust (the stored column's name, not the term)

**Confirm**:
Marking sections checked, naming the version of each that was read, so a section rewritten since is not taken for the text that was checked. Only a person's own words make a check human; an agent cannot claim to be one.

### Changes

**Change**:
One write: who made it, when, what kind, an optional reason, and the text or value before and after for everything it touched. No note changes without one.
_Avoid_: Edit (one kind of change), commit, revision

**History**:
The changes to a note or to the whole store, newest first.

**Revert**:
Undoing one change by making a new change that puts back what it replaced, or putting a note back as at a version. It is refused, naming the change, when a later change touched the same section or field, and can itself be reverted.
_Avoid_: Rollback, restore (that is a snapshot's word)

### Links

**Link**:
A reference one note's text makes to another note, as an author wrote it: a markdown link or a wikilink, or a source that names another note. A link to a web address is not one, and neither is sharing a folder.
_Avoid_: Relation, edge (in documentation), sibling

**Backlink**:
A link pointing at a note from another note's text.

**Unresolved link**:
A link to a note that does not exist yet. It is kept, stands for knowledge not written yet, and is repaired when the note is created; the most wanted are listed by `stats`.
_Avoid_: Broken link, dead link

### Embeddings

**Embedding provider**:
What turns text into the vectors meaning search compares: `local` (a model run on the machine), `openai` (an endpoint that speaks that protocol) or `hash` (a deterministic stand-in for tests).
_Avoid_: Embedder (the model's own process), model (the model is one thing a provider runs)

**Vector space**:
A model and a width together. Vectors of different spaces cannot be compared, so the store is in exactly one space, and moving it to another is a **re-embed** that keeps the old vectors until the new set is complete.

**Re-embed**:
Moving the store to another vector space.

### Keeping the store

**Snapshot**:
A consistent copy of the whole store at one moment, taken before the first write of each day or on demand.
_Avoid_: Backup (the command's name and the act), dump

**Off-machine copy**:
A snapshot sent to another machine, which holds it only if it arrived whole.

**Export**:
The notes written out as markdown, one file per note, to read or keep. It is marked as a copy and nothing reads it back.

**Import**:
Building a store from Lattice 2's markdown files and Lattice 1's library, installed only when every note came through exactly.
