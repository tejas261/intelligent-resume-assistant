# RAG Implementation — Document Assistant

This document explains how Retrieval-Augmented Generation (RAG) is implemented
in this project: what each piece does, why it was built that way, and the
tradeoffs involved.

## TL;DR

The agent answers open-ended questions about an **uploaded document** by
**retrieving** the most relevant passages, instead of stuffing the whole
document into the prompt. Nothing in the pipeline is resume-specific. The
pipeline is:

```
document text (PDF, TXT or Markdown)
   │  chunk (paragraph-aware, sentence groups)
   ▼
chunks ──► embed (all-MiniLM-L6-v2, local, 384-dim, normalized)
   │
   ▼
Postgres table `document_chunks` (pgvector, cosine, `session_id`-scoped)
   │
   ▼  top-k nearest, retrieved once per turn before the LLM call
retrieved passages ──► system prompt + a `semantic_search` tool for re-querying
```

Embeddings are computed **locally** (no embedding API key — via
`@xenova/transformers`) and the vectors are stored in **Postgres with pgvector**
(Neon). The index survives serverless cold starts, which an in-process index
cannot. Upload runs **no LLM call**: text → chunks → vectors.

## Architecture

### Components added

| File | Responsibility |
|------|----------------|
| `src/lib/rag/embeddings.ts` | Loads `all-MiniLM-L6-v2` once (singleton) and turns text into 384-dim normalized vectors. |
| `src/lib/rag/chunker.ts` | Splits text on paragraph boundaries, then groups sentences up to 40 words per chunk. |
| `src/lib/rag/vector-store.ts` | pgvector access: `buildIndex`, `semanticSearch`, `keywordSearch`; self-provisions the table and HNSW index. |
| `src/lib/rag/ingest.ts` | Orchestrates document text → chunks → embeddings. |
| `src/lib/tools.ts` | `semantic_search` (vectors) and `keyword_search` (exact strings); `executeTool` is async. |
| `src/lib/agent.ts` | Pre-retrieves passages per turn, trims history and keeps a rolling summary, runs the tool loop. |

### Where it plugs into the existing app

- **Upload** (`/api/upload`): extracts the text and calls
  `ingestDocument(sessionId, text)`. No structuring LLM call and no session
  object.
- **Restore** (`/api/restore`): the client keeps the document text in IndexedDB
  and re-indexes it on restore, so nothing is re-parsed.
- **Chat** (`/api/chat` → `agent.ts`): the client sends the conversation with
  every request. The server keeps no session state, so a restart or a second
  instance cannot lose a chat. Retrieval runs **before** the LLM call, so the
  common question costs one call. The LLM may still call `semantic_search` or
  `keyword_search` when the passages miss.

## How each step works (and why)

### 1. Chunking — `chunker.ts`

Text is split on **sentence boundaries, grouped up to 40 words** per chunk.

- **Why chunk at all?** Embedding one giant resume into a single vector blurs
  everything together; you can't retrieve "the leadership bit" specifically.
  Smaller chunks give sharper, more targeted retrieval.
- **Why sentences, not word windows?** A resume bullet is one self-contained
  claim, so sentence chunks hold one topic each. Fixed 120-word windows did
  not: on a one-page (~500 word) resume they produced exactly 5 chunks, so
  top-5 returned the entire document and every score bunched at 0.37-0.51 —
  retrieval that selected nothing. At 40 words the resume is ~17 chunks and
  top-4 covers ~24% of it.
- **Tradeoff:** bigger chunks = more context but noisier/diluted matches;
  smaller chunks = sharper matches but more chunks and risk of losing
  surrounding context. `size` is the knob, and the eval measures it.

### 2. Embeddings — `embeddings.ts`

Uses `Xenova/all-MiniLM-L6-v2` via `@xenova/transformers`, running locally.

- An **embedding** is a dense vector where semantic similarity ≈ geometric
  closeness. "Node.js backend" and "Express server" land near each other;
  "watercolor painting" lands far away.
- `pooling: 'mean'` collapses per-token vectors into one vector per chunk.
- `normalize: true` makes every vector unit length, so cosine similarity is a
  clean, well-scaled measure of relevance — which is what the pgvector index is
  configured to use (`vector_cosine_ops`).
- The model is loaded as a **singleton** (~90 MB, downloaded once then cached);
  reloading per request would be far too slow.
- **Why local instead of OpenAI embeddings?** No API key, no per-call cost, and
  the LLM provider here (Groq) doesn't serve embeddings. Tradeoff: a smaller
  384-dim model is less powerful than `text-embedding-3-small` (1536-dim), but
  it's more than enough for retrieval inside one uploaded document.

### 3. Vector store — `vector-store.ts`

One Postgres table, `document_chunks`, holds every session's chunks:
`(session_id, chunk_index, content, embedding vector(384))`, primary key
`(session_id, chunk_index)`, plus an HNSW index on `embedding vector_cosine_ops`.
Every read and write is scoped by `session_id` — the usual multi-tenant pattern,
one table for all documents.

- `buildIndex`: deletes the session's rows and inserts the new ones **in one
  transaction** on a single checked-out client, so a failed rebuild cannot leave
  half a document indexed, and a shorter new version cannot leave stale chunks.
- `semanticSearch`: embeds the query the same way and runs
  `ORDER BY embedding <=> $2::vector LIMIT k`. `<=>` is cosine distance, so the
  query returns `1 - distance` to keep the "higher = more relevant" contract.
- `keywordSearch`: `ILIKE '%term%'` over the same rows. Embeddings miss literal
  tokens (codes, clause numbers, dates), so this backs them up.
- The schema (extension, table, index) is created on first use, so an empty
  database needs no migration step.
- **Why not in-process memory?** The app runs on Vercel, where the filesystem is
  ephemeral and functions are short-lived. An in-memory index dies on every cold
  start and grows without limit. Postgres keeps the index durable and shared.
  HNSW makes the nearest-neighbour query approximate, which is far more
  precision than one document needs.

### 4. The agent tool — `tools.ts` + `agent.ts`

Two tools remain, both document-agnostic:

- `semantic_search` — meaning-based, for conceptual questions.
- `keyword_search` — exact substring, for names, codes, clause numbers and
  dates that embeddings miss.

The agent also receives the top-4 passages up front, so it only calls a tool
when those passages do not cover the question. `executeTool` is async because
retrieval embeds the query and queries Postgres.

### 5. Grounding guardrail

`semantic_search` only returns chunks whose similarity clears a relevance
threshold (`RELEVANCE_THRESHOLD = 0.25`). If nothing clears it, the tool
returns an explicit "no relevant passages found" note, and the system prompt
instructs the model to answer **"Not mentioned in resume"** and populate
`missing_data` rather than guess.

This is the core anti-hallucination pattern: **answer only from retrieved
context, and refuse when there's no grounding.** It ties RAG into the app's
existing structured-output guardrails (`confidence`, `source`, `missing_data`).

## Evaluating retrieval — `eval.ts`

Retrieval and answer quality are measured, not eyeballed.
`src/lib/rag/eval.ts`:

- chunks, embeds and indexes a fixed sample document;
- maps each question to marker strings. A chunk is relevant when it contains a
  marker, so the labels survive a chunk-size change;
- runs the real answer path, then asks an LLM judge to score the answer from 1
  to 5;
- keeps six unanswerable cases. Three are off-topic. Three are in-domain but
  not answered by the document.

Metrics at K=4, the value the app uses:

| Metric | Question it answers |
|---|---|
| Precision@K | How many returned chunks are relevant? |
| Recall@K | How many relevant chunks came back? |
| MRR@K | How early does the first relevant chunk appear? |
| nDCG@K | How good is the whole ranking? |
| Hit@K | Did any relevant chunk come back? |
| Abstention | Did the app refuse an unanswerable question? |
| Judge mean | How good is the answer, per the model? |

```bash
npm run eval:rag
```

**Why it earns its keep:** the eval found a real chunking bug. A payment
sentence and a security sentence shared one chunk, so the correct chunk scored
**0.206** and fell below the 0.25 threshold. Splitting on paragraph boundaries
moved it to **0.618**.

Current run: hit rate **27/27**, Precision@4 **0.306**, Recall@4 **1.000**,
MRR@4 **1.000**, nDCG@4 **0.997**, abstention **6/6**, case pass **33/33**.
Judge **5.00/5 over 32 of 33 answers**. One judge call returned no usable score.
The judge is a separate request, so a missing score does not change the case
pass count.

Three readings need care. Precision@4 divides by 4, so one relevant chunk per
question gives 0.25 by definition. The judge uses the same model as the app, so
its score is a signal, not a calibrated measure. These numbers are not
comparable with BEIR or MS MARCO, because the eval uses one 20-chunk document.

## Running it

Native modules that must not be bundled are declared in `next.config.ts`:

```ts
serverExternalPackages: ["pdf-parse", "@xenova/transformers"]
```

Set a pgvector-enabled Postgres connection string (locally in `.env.local`, and
in the Vercel project's environment variables for deployment):

```
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
```

The `vector` extension, table and HNSW index are created automatically on first
use, so any empty Postgres with pgvector works (Neon, Supabase, local docker).

> Requires Node.js >= 20.9 (Next.js 16). On first run, the embedding model
> (~90 MB) downloads and is cached. The eval harness (`npm run eval:rag`) writes
> to the same database, so it needs that same connection string.

```bash
npm install
npm run dev      # upload a resume, then ask an open-ended question
npm run build    # production build (TypeScript-checked)
```

## What I'd improve next (and why)

- **Section-aware chunking** — done in `chunker.ts`: sentence-aligned chunks
  with a 40-word cap. Next step is header-aware grouping (EXPERIENCE / SKILLS
  as chunk prefixes) so a retrieved bullet carries the role it came from.
- **Hybrid search** — combine keyword (BM25) with vector search to catch exact
  terms (e.g. a specific tool name) that embeddings can miss.
- **Re-ranking** — run a cross-encoder over the top-k to reorder by true
  relevance before handing them to the LLM.
- **Grow the eval set** — the current harness (see above) uses one sample
  document; expand to many document types and more questions so the hit-rate
  reflects real retrieval difficulty.
- **Skip re-embedding on restore** — done: `hasIndex` now guards the restore
  path, so a session whose chunks still exist skips the work.

## Glossary (quick reference)

- **Embedding** — a vector capturing meaning; close vectors ≈ similar text.
- **Cosine similarity** — angle-based similarity; equals inner product for
  normalized vectors.
- **top-k** — the k nearest chunks returned for a query.
- **ANN** — approximate nearest neighbor (HNSW/IVF); trades a little recall for
  large speed/memory wins at scale. This project uses an HNSW index over
  pgvector in cosine space.
- **Grounding** — constraining the model to answer only from retrieved context.
