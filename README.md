# @zabaca/lattice

**A local note store that every agent session asks first**

[![npm version](https://img.shields.io/npm/v/@zabaca/lattice.svg)](https://www.npmjs.com/package/@zabaca/lattice)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Lattice keeps what your agents have researched in one SQLite database on your
machine and hands it to every Claude Code session through an
[MCP](https://modelcontextprotocol.io) server. Before a session researches, it
asks Lattice what is already known; when it learns something, it writes it
back. Every change is attributed, kept in a history, and can be undone. Search
is keyword and meaning at once. Nothing leaves your machine, and there is no API
key to obtain.

Lattice does not research. It answers what is known and records what an agent
tells it; how to find out more (the web, your data, source code) is the calling
agent's choice.

> **Not released yet.** This README describes Lattice 3, the note store, which is
> on `main` and not yet on npm. The current npm release is **2.1.0**, Lattice 2,
> which keeps notes as markdown files: `bun add -g @zabaca/lattice` installs that,
> and its README is the one on [npm](https://www.npmjs.com/package/@zabaca/lattice).
> Until 3.0.0 is published, run Lattice 3 [from a checkout](#from-a-checkout).

---

## What you need

- **Bun** (the CLI and the server run on Bun).
- Nothing else. The store is a SQLite file, and embeddings are produced
  in-process: no database server, no container, no embedding API key.

---

## Quick start

Once 3.0.0 is on npm (until then, see [From a checkout](#from-a-checkout)):

```bash
bun add -g @zabaca/lattice
lattice init                    # creates ~/.lattice and downloads the embedding model (about 145 MB, once)
claude mcp add --scope user lattice -- lattice mcp
```

That registers the server for every project. Each session starts its own
`lattice mcp`, and all of them share `~/.lattice/store.db`. To make sessions
actually use it, tell them to in your agent instructions (for Claude Code,
`~/.claude/CLAUDE.md`), for example:

```
Before researching or answering from memory, ask Lattice (its recall tool). When you learn something durable, write it back (create_note, append, edit).
```

### From a checkout

Run the server from the source instead of an installed package with absolute
paths (an MCP client cannot start a shell function):

```bash
git clone https://github.com/Zabaca/lattice.git /path/to/lattice
cd /path/to/lattice && bun install
bun run src/main.ts init        # creates ~/.lattice and downloads the embedding model
claude mcp add --scope user lattice -- /path/to/bun run --no-env-file \
  --config=/path/to/lattice/bunfig.toml /path/to/lattice/src/main.ts mcp
```

`--no-env-file` and `--config` keep a project's own `.env` and `bunfig.toml` out
of the server, which Claude Code starts in whichever project the session is in.

### Coming from Lattice 2 (markdown files)

Lattice 2 kept notes as markdown files in `~/.lattice/docs` with a file index.
`lattice import` reads those files (and, if there, Lattice 1's library in
`~/.lattice/archive/v1`), builds the store, and installs it only when every
note's text and fields came through exactly and search answers as the index did:

```bash
lattice import          # prints the report; exit 1 and "SOMETHING DIFFERS" means nothing was installed
```

It writes nothing to the files. When you are satisfied, move `~/.lattice/docs`
to `~/.lattice/archive/v2`; nothing reads it but `lattice import`. Lattice 2
stays on npm as `@zabaca/lattice@2`.

---

## The tools

Every tool answers in short JSON; lists give names plus one line; a refusal says
what to do next.

| Tool | What it does |
|---|---|
| `recall` | Ask what is known. Hybrid search; each passage comes with its note, its section, whether it is checked, whether it is old or stale, and whether search ran in full. |
| `read_note` | A note's outline (section ids, sizes, checked) and its text; long notes give the outline and the first section, then sections by id. Can read an earlier version. |
| `list_notes` | Browse by type or tag, paged. |
| `links` | A note's links out, links in, and links to notes not written yet. |
| `stats` | Counts, search health, recent changes, the notes most wanted, the last backup and the last off-machine copy. |
| `history` | The changes to a note or to the whole store, newest first; one change in full. |
| `create_note` | A new note, named from its type and title. Refused if the name is taken. |
| `edit` | Replace a quoted passage (it must occur exactly once) or a whole section, several at once, all or none. |
| `add_section`, `remove_section`, `move_section` | Reorganize a note by section id. |
| `append` | Add a finding to a section (default "Key findings"), with its source. |
| `set_fields` | Title, description, status, stale-after date, tags and sources. |
| `rename_note`, `archive_note` | A new name (the old one keeps working); hide a note without losing it. |
| `confirm` | Mark sections checked, by the caller or (on a person's word, `human_said`) by that person. A later write unchecks the section it touched. |
| `revert` | Undo one change, or put a note back as at a version. Refused, naming the change, when a later one touched the same section. |

A note is its fields plus an ordered list of sections, each with a short id that
never changes. A section's text runs from its heading line to the next heading,
so the sections joined in order are the note's markdown. What an agent writes
counts at once and is marked unchecked until someone confirms it. Two sessions
changing different passages of one note both land; two changing the same
passage, the second is refused ("read the section again").

---

## The documents

A note has a type, a title, a description, tags, sources, a status and an
optional stale-after date, plus any other fields it was written with. Its name
is its type's folder and a slug: a note of type `Research` titled `Tesla Model S
value retention` is `research/tesla-model-s-value-retention`. Links between
notes are ordinary markdown links and wikilinks in the text; a link to a note
that does not exist yet is kept, and `stats` lists the most wanted.

`lattice export [dir]` writes the store out as markdown, one file per note, to
read or keep. The export is marked as a copy and nothing reads it back.

---

## CLI reference

The CLI is for people and tests; agents use the tools.

<details>
<summary><b>Commands</b></summary>

```bash
lattice init                   # Create the home, an empty store, and download the embedding model
lattice mcp                    # Serve the tools over stdio (what a session starts)
lattice status                 # What the store holds, search health, last backup and off-machine copy
lattice search "query"         # Hybrid search over passages
lattice rels research/some-note  # A note's links, backlinks and unresolved links
lattice sql "SELECT ..."       # Read-only SQL against the store
lattice history [note]         # The changes, or --change <id> for one in full
lattice revert <change>        # Undo one change (or: revert <note> --version n --current m)
lattice export [dir]           # Write the store out as markdown (a copy, never read back)
lattice backup [--remote host:dir]  # Snapshot the store now; copies it to another machine when one is named
lattice embed                  # Embed what has no vector (--retry-failed, --reembed)
lattice import                 # Build the store from Lattice 2's files and Lattice 1's library
lattice vector --in a --out b  # Embed a JSON Lines file of texts into a file of vectors (--query for questions); opens no store
```

### `lattice vector`

For another program that keeps its own store and only needs this machine's
embedding model. It selects the configured provider (the same
`LATTICE_EMBED_*` variables as `embed`), embeds, and opens no Lattice store. The
local model's weights are fetched once into `<home>/models` unless they are
already there; `LATTICE_OFFLINE=1` refuses that fetch (only the `local` provider
reads it, so with `openai` the texts still go to its endpoint).

```bash
lattice vector [--query] --in texts.jsonl --out vectors.jsonl
```

`texts.jsonl` holds one JSON string a line. `vectors.jsonl` gets one JSON array
of numbers a line, in the same order, each of unit length. `--query` embeds the
texts as questions rather than passages, which an asymmetric model such as the
default needs for a search. Standard output is one line naming the model and the
width of every vector (`{"model":"nomic-embed-text-v1.5","dim":512,"count":2,"kind":"passage"}`),
which a caller records so it never compares vectors from two spaces. The answer
goes to a file because a pipe cuts a long one short at 64 KiB.

### `lattice search`

The same engine as the `recall` tool. One query runs keyword matching and
semantic matching over the same filtered candidate set and the rankings are
fused, so an exact identifier and a paraphrase that shares no words with the
note both find their answer. The top hits are then expanded one hop over the
links the authors wrote, in both directions, always ranked below the direct hits.

```bash
lattice search "query"                   # Passages, with neighbours below them
lattice search "query" --json            # The same result, machine-readable
lattice search "query" --concepts        # Which note, rather than which passage
lattice search "query" --expand 5        # More neighbours (default 3)
lattice search "query" --no-expand       # Direct hits only
lattice search "query" --require-embeddings  # Fail instead of degrading
lattice search "query" --type Research --tag core
lattice search "query" --candidates 30   # Reranker reads deeper (default 20)
lattice search "query" --require-rerank  # Fail if a configured reranker fell back
```

With no usable embedding the search still answers from keywords alone and says
so (`"degraded": true` with a reason in `--json`; `recall` and `stats` say it
too). A reranker is optional and off by default: `LATTICE_RERANK_PROVIDER=jev`
sends the fused top hits to TypeSafe's Jev, needs `TYPESAFE_API_KEY`, and takes
the model from `LATTICE_RERANK_MODEL` (default `jev-latest`).

### `lattice sql`

Runs a query against the store and prints the rows as JSON. SQLite's own
`query_only` mode enforces the read-only part: notes change only through the
tools, so that every change is in the history.

```bash
lattice sql "SELECT identifier, title FROM concepts LIMIT 10"
lattice sql "SELECT type, count(*) AS n FROM concepts GROUP BY type"
```

### `lattice backup`

Takes a snapshot of the store into `~/.lattice/backups` (the server also takes
one before the first write of each day; the last 30 of each kind are kept). When
`LATTICE_BACKUP_REMOTE` is set, or `--remote user@host:folder` is given, it
copies the snapshot to another machine as well; see below.

</details>

---

## Configuration

### Environment variables

| Variable | Description | Default |
|----------|-------------|---------|
| `LATTICE_HOME` | The Lattice home directory | `~/.lattice` |
| `LATTICE_EMBED_PROVIDER` | `local` (a real model, in-process), `openai` (an OpenAI-compatible endpoint, see below) or `hash` (deterministic, for tests). An unknown name is an error, never a silent fallback. | `local` |
| `LATTICE_EMBED_MODEL` | Which registered model to use; with `openai`, the model name the endpoint knows (required) | `nomic-embed-text-v1.5` |
| `LATTICE_EMBED_DIM` | Stored vector width; only a model trained for truncation may go below its native width. With `openai`, the width the model returns (required) | `512` |
| `LATTICE_EMBED_BASE_URL` | `openai` only: where `/embeddings` hangs from | `https://api.openai.com/v1` |
| `LATTICE_EMBED_API_KEY_ENV` | `openai` only: the *name* of the variable that holds the key, never the key | `OPENAI_API_KEY` for the hosted API, none otherwise |
| `LATTICE_EMBED_REQUEST_DIMENSIONS` | `openai` only: set to `1` to ask the endpoint for `LATTICE_EMBED_DIM` dimensions (`text-embedding-3-*` accept it; other models refuse) | unset |
| `LATTICE_EMBED_BATCH` | `openai` only: passages per request | `32` |
| `LATTICE_EMBED_RETRY_BASE_MS` | `openai` only: the first wait before a retry, doubling after (a `Retry-After` is honoured, up to 10 s) | `500` |
| `LATTICE_MODEL_DIR` | Where model weights are cached | `$LATTICE_HOME/models` |
| `LATTICE_EMBED_IDLE_SECONDS` | How long a session's server keeps its model process without a question or a write; `0` keeps the model in the server's own process for good | `600` |
| `LATTICE_OFFLINE` / `HF_HUB_OFFLINE` | Never download; use what is already cached | unset |
| `LATTICE_HF_MIRROR` | Download the weights from somewhere other than the hub (`HF_ENDPOINT` also works) | unset |
| `LATTICE_BACKUP_REMOTE` | Where to copy the daily snapshot, as `user@host:folder` (over ssh) | unset |
| `LATTICE_SSH` | The ssh program, if not `ssh` | `ssh` |
| `TYPESAFE_API_KEY` | The key the `jev` reranker sends to TypeSafe | unset |

Changing the model is safe: vectors from two models are not comparable, so a
store embedded with one refuses to search or embed under another (it answers by
keyword, and says so), naming both models and the number of passages affected,
and `lattice embed --reembed` rebuilds the vectors, keeping the old ones until
the new ones are complete, so an interrupted rebuild still searches correctly
and simply resumes.

### Storage and backups

```
~/.lattice/
├── store.db         # The notes: the only copy
├── backups/         # Snapshots of store.db
├── export/          # Where `lattice export` writes by default
├── archive/         # Earlier versions' notes (v1, v2); only `lattice import` reads them
└── models/          # Cached embedding weights
```

`store.db` is the only copy of the notes. The server takes a snapshot before the
first write of each day and keeps the last 30, which guards against a bad day or
a damaged file. The snapshots sit on the same disk, so to survive losing the
machine, name another one:

```bash
claude mcp add --scope user lattice -e LATTICE_BACKUP_REMOTE=me@other-box:lattice-backups -- lattice mcp
```

The first write of each day then starts a copy of that day's snapshot over ssh in
the background (key-based login; ssh never prompts). A copy that fails, because
the machine is off or ssh is not set up, never affects a write: `stats` and
`lattice status` show the last good copy and the last error, and a later write
tries again after 15 minutes. The other machine keeps the newest 30 and holds
only whole snapshots, each a SQLite file you can open as it is.
`lattice backup` copies a fresh snapshot on demand. Nothing is
scheduled: no LaunchAgent, no cron.

<details>
<summary><b>How it works</b></summary>

### Writes and history

Every write is one change, recorded in the transaction that makes it: the note,
the version it made, when, who (the client and the project folder the session
runs in, plus an optional name), the kind, an optional reason, and the text or
value before and after of every section and field it touched. There is no write
without a change. Reading an earlier version and undoing a change come from
that record.

### Indexing

The search index (passages, keyword index, vectors, links) is derived from the
sections and refreshed by every write; a passage whose text did not change keeps
its vector, so a one-passage edit embeds one or two passages. If embedding fails,
the write still lands, its passages are found by keyword, and `recall` and
`stats` say so.

### Embeddings

Embeddings are produced in-process behind the `EmbeddingProvider` seam
(`src/embed/provider.ts`). The default `local` provider runs a real ONNX model in
the process's own memory from weights cached under the Lattice home: no daemon,
no API key, and no network once the model is there. The model loads only when a
session first asks or writes, and then takes about 400 MB. In a session's server
it runs in a child process that stops after 10 minutes without a question or a
write (`LATTICE_EMBED_IDLE_SECONDS`), so an idle session holds none of it; the
next question starts it again, which adds about a third of a second. `hash` is the
deterministic alternative with no model on disk; it is not a semantic model, so
with it ranking is what keyword search alone would give.

A vector space is a `(model, dim)` pair, and the one the store is in is recorded
rather than inferred, so two models can never be mixed.

#### Embedding with an OpenAI-compatible endpoint

Instead of the local model, Lattice can ask any server that answers
`POST <base>/embeddings` the way OpenAI's does. Nothing is downloaded and no model
process is started; each passage is a request, sent in batches of 32, with the
key in an `Authorization` header and nowhere else.

The hosted API (the key stays in your environment; Lattice is told only the
variable's name, and refuses a value that looks like a key):

```bash
export OPENAI_API_KEY=...            # however you keep it
export LATTICE_EMBED_PROVIDER=openai
export LATTICE_EMBED_MODEL=text-embedding-3-small
export LATTICE_EMBED_DIM=1536        # the model's own width
# For a narrower stored vector, name it and ask for it:
#   LATTICE_EMBED_DIM=512 LATTICE_EMBED_REQUEST_DIMENSIONS=1
```

A server on your own machine, here Ollama's OpenAI-compatible endpoint (it wants
no key, and none is sent unless you name a variable with `LATTICE_EMBED_API_KEY_ENV`):

```bash
ollama pull nomic-embed-text
export LATTICE_EMBED_PROVIDER=openai
export LATTICE_EMBED_BASE_URL=http://localhost:11434/v1
export LATTICE_EMBED_MODEL=nomic-embed-text
export LATTICE_EMBED_DIM=768
```

LM Studio, llama.cpp's server and vLLM work the same way with their own base URL.
Put the variables where your agent's MCP entry can see them (its `env` block, or
your shell), then run `lattice embed --reembed` once to move an existing store to
the new space.

How it behaves:

- A vector is tied to the model *and* width that made it, recorded as
  `openai:<model>`. A store embedded with anything else refuses to search or embed
  under this setting, naming both and pointing at `lattice embed --reembed`, which
  rebuilds without losing the old vectors until the new ones are complete. Two
  servers that serve the same model name are not told apart: run `--reembed` after
  moving a store to a different server.
- A reply of any other width than `LATTICE_EMBED_DIM` is refused whole and names
  the setting; nothing of it is stored.
- 429, 5xx and a request that gets no answer in 30 s are retried with a doubling
  wait (`Retry-After` honoured, up to 10 s), but one call never spends more than
  30 s in all (12 s and one retry for a question), and after a call ran out of
  tries the next ones fail at once for 30 s, so a dead endpoint does not slow
  every question and write. A refused key or a wrong address is not retried. If
  the endpoint stays down the write still lands, its passages are found by keyword
  only, the reply says so, and `lattice embed` finishes them when it is back.
- The key is read once from the variable you name and is in no error, log line or
  recorded failure, even if a server echoes it back. A key is never sent over plain
  `http` to another machine, never to a redirect, and the hosted API's key is not
  sent to an endpoint you pointed elsewhere unless you name it. A
  `LATTICE_EMBED_BASE_URL` that is set but blank is refused rather than read as
  the hosted API.
- What leaves your machine for the endpoint you chose: the text of every passage
  you write, each note's title, description and tags, every question you `recall`
  or search, and, on `lattice embed --reembed`, the whole store. The `local`
  provider sends none of it anywhere.

### Ranking

The keyword leg and the semantic leg run over one filtered candidate set and
are fused with reciprocal rank fusion, because a BM25 score and a cosine are not
comparable quantities. A similarity below the floor never enters the fusion.
Nothing about a note's age changes its rank: notes marked old (imported from
Lattice 1) and notes past their stale-after date rank by how well they match,
and come back marked old or stale for the reader to weigh.

</details>

---

## Contributing

<details>
<summary><b>Development</b></summary>

```bash
git clone https://github.com/Zabaca/lattice.git
cd lattice
bun install

bun test              # The suite: the CLI seam and the MCP server seam
bun run check         # tsc --noEmit && biome check
bun run lattice -- status   # Run the CLI from source
bun run build
```

`bun run eval:scifact` measures search quality (hit@k, MRR@10) on a subsample of
the SciFact benchmark, imported into a store with the real embedding model. The
first run downloads about 5 MB into `eval-cache/` and embeds for a few minutes;
later runs reuse the home and only re-run the queries. `--docs`, `--queries`,
`--seed`, `--fresh` and `--json` are the knobs. `--rerank jev` runs every search
with the Jev reranking stage on (`--candidates`, default 20) and needs
`TYPESAFE_API_KEY` (or the SOPS-encrypted `secrets.yaml`).

`CLAUDE.md` describes the code; `docs/adr/0001-notes-live-in-a-store.md` records
why the notes moved from files to a store.

</details>

Contributions are welcome! Please feel free to submit a Pull Request.

---

## License

MIT License - see [LICENSE](LICENSE) for details.
