# Document RAG: End-to-End Interview Guide
Code-verified walkthrough | 19 December 2026

## The 60-second answer
“I built a document question-answering app with tool-driven RAG. The server keeps no chat state. The browser sends the conversation on every turn.

An upload extracts text from a PDF, TXT or Markdown file. One LLM call extracts preview metadata: title, subtitle, summary, topics, highlights, dates and figures. If that call fails, the upload continues and local heuristics fill the preview. The panel shows the LLM summary without truncation.

I split text on paragraph boundaries, then group sentences up to 40 words per chunk. Local MiniLM embeddings (384 dimensions, normalized) go into Postgres with pgvector on Neon, with an HNSW cosine index.

Each question gets semantic top-4 retrieval with a 0.25 threshold. The model can also call a keyword tool for exact codes, dates and clause numbers. It can make at most two tool rounds. The prompt gets retrieved passages, a 6-message and 4,000-character window, and a rolling summary of older turns.

The browser stores up to three sessions in IndexedDB, including document text. On restore, the server rebuilds the vector index only when rows are missing.

A 33-case eval measures Precision@4, Recall@4, MRR@4, nDCG@4, Hit@4, abstention and answer quality with an LLM judge.”

## 1. Input and preview metadata
The upload path accepts PDF, TXT and Markdown files. It rejects unsupported files and files above 5 MB. PDF text extraction handles text PDFs only. The app has no OCR, so an image-only PDF cannot be read. Empty extracted text returns an error.

One LLM call extracts preview metadata from the first 24,000 characters. It requests a title, subtitle, summary, topics, highlights, dates and figures. The prompt limits the summary to 2 or 3 sentences and 60 words. Schema validation checks the result. The preview panel shows the returned summary in full, without truncation.

If the preview call fails, the upload still succeeds. A local fallback builds a short overview and lists key terms, dates and amounts. The preview metadata is for display only. It does not enter the retrieval or answer path.

## 2. Chunking
The app splits text on blank lines into paragraphs. A chunk never spans two paragraphs. Inside a paragraph, the app splits on sentence boundaries and groups sentences up to 40 words per chunk. A long sentence, table row or list item without sentence breaks is hard-split into 40-word pieces. Chunks do not overlap.

**Why this shape:** Fixed word windows mixed unrelated topics. In one measured failure, a payment sentence and a security sentence shared one chunk. The correct chunk scored 0.206 against the security question, below the 0.25 threshold. Splitting on paragraph boundaries raised that score to 0.618. Short, topic-aligned chunks give sharper embeddings.

**Tradeoff:** 40 words may separate a fact from nearby context. No overlap can lose boundary detail. The eval measures chunking changes instead of relying on intuition.

## 3. Embeddings and vector store
The app embeds each chunk with `all-MiniLM-L6-v2` on the local process. It uses mean pooling and normalization. Each vector has 384 dimensions. Local inference avoids an embedding API key and per-call cost. The tradeoff is a smaller model than hosted embedding services. The app loads the model once per process and reuses it.

Vectors live in Postgres with pgvector on Neon. The shared table stores `session_id`, `chunk_index`, passage text and a `vector(384)` embedding. The primary key is `(session_id, chunk_index)`. An HNSW index uses `vector_cosine_ops`. The app creates the extension, table and index on first use, so a fresh database needs no manual migration.

Reindexing runs in one transaction. It deletes that session's old rows, inserts the new chunks and commits. A failed rebuild rolls back. This stops a half-indexed document or stale rows from a shorter version. The `session_id` filter isolates sessions in queries, but it is not authentication.

Postgres keeps the index through cold starts and server restarts. An in-process vector store would lose data on each cold start and grow without limit. HNSW performs an approximate nearest-neighbour search. For one uploaded document, that approximation is acceptable.

## 4. Retrieval and hybrid search
Before the main LLM call, the app embeds the question and fetches the top 4 chunks for the session. It keeps chunks with cosine similarity at or above 0.25. pgvector uses cosine distance `<=>`, and the app converts it to similarity with `1 - distance`. Higher is better.

A short follow-up of 6 words or fewer is searched with the previous user question. A longer question is searched as written. This simple query rewrite gives terms to follow-ups such as “and in Q3?”.

The model also gets two tools:

- `semantic_search` embeds a new query and returns the top matches above 0.25.
- `keyword_search` runs a case-insensitive substring match over the same session. It returns matching chunks in chunk order.

Hybrid retrieval here means semantic search plus exact keyword lookup. It is not BM25 fusion. Keyword search catches literal tokens that embeddings often miss: names, codes, clause numbers and dates. Semantic search catches paraphrase. The tool results return plain text and scores rounded to three decimals.

**There is no reranker.** The app keeps the database order by cosine distance. Thresholding removes weak chunks. It does not reorder or rescore candidates. Empty semantic results return an explicit note that no relevant passage exists. Empty keyword results return a note that the string is absent.

## 5. Context window, rolling summary and sessions
The server keeps no conversation state. Each request carries `sessionId`, document name, messages, summary and summarized count. The response returns the answer, updated summary and updated count. A server restart or a second instance cannot lose a chat.

The agent sends the last 6 prior messages that fit within 4,000 characters. The current question always goes to the model. Older turns become a rolling summary of at most 120 words. The summary prompt keeps facts, names, numbers, decisions and unanswered questions. The app calls the summarizer only when new messages leave the window. A failed summary call returns the previous summary, so the answer still succeeds.

The request accepts at most 100 messages. The server trims the oldest messages and adjusts the summarized count to match. This limits a large or buggy client payload. The window itself is much smaller than this cap.

The browser stores up to three sessions in IndexedDB. The client evicts the oldest session when a new one exceeds the cap. A session holds the document, its text, messages, summary and summarized count. On restore, the server checks whether rows exist in Postgres. If rows exist, it skips re-embedding. If rows are missing, it indexes the stored text. If preview metadata is missing, the server extracts it again and the client saves it.

**Tradeoff:** Client-side sessions keep the server simple, but chats live only in that browser. The rolling summary can lose fine detail. The vector index remains in Postgres.

## 6. Prompt, tools and grounding
The system prompt includes the document name, the rolling summary and the initial top-4 passages. It tells the model to answer only from retrieved passages, the summary or the title. If the answer is absent, the model must say “Not mentioned in the document” and list the missing items. It must not use general knowledge. Answers must be 1 to 3 sentences and under 60 words.

The model receives two tool schemas. It can call them for at most two rounds. The loop appends each assistant tool call and each tool result to the message list. If the loop runs out, one fallback call asks for the final JSON answer without tools. Generation uses temperature 0 for repeatable extraction.

The model returns JSON with four fields:

- `answer`: the final text.
- `confidence`: a number from 0 to 1.
- `source`: `document` or `inference`.
- `missing_data`: a list of absent items.

The app strips Markdown fences, parses the JSON and validates the shape. Invalid output becomes a fallback with the raw content as the answer, confidence 0.5, source `inference` and a format-failure note. The app does not make a repair call. Confidence is model-reported. It is not calculated from retrieval scores. The app does not provide chunk or page citations.

These are prompt and schema guardrails. They are not proof of factual correctness. The relevance threshold and the refusal prompt do most of the grounding work.

## 7. Evaluation and benchmark position
The eval runs on one fixed 20-chunk policy document. It has 33 cases: 27 answerable, 3 off-topic and 3 in-domain unanswerable. The answerable set includes single-chunk facts and 6 multi-chunk questions. It labels a chunk as relevant when the chunk contains an expected substring marker. Markers survive a chunk-size change. Multi-chunk cases have two relevant chunks.

The eval uses the same K=4 and 0.25 threshold as the app. It computes:

| Metric | Question it answers |
|---|---|
| Precision@4 | How many of the top 4 chunks are relevant? |
| Recall@4 | How many relevant chunks came back? |
| MRR@4 | How early does the first relevant chunk appear? |
| nDCG@4 | How good is the whole ranking? |
| Hit@4 | Did at least one relevant chunk come back? |
| Abstention | Did the app refuse an unanswerable question? |
| Judge mean | What score did an LLM give each answer? |
| Case pass | How many cases met the pass rule? |

A positive case passes when a relevant chunk appears in the top 4. An off-topic case passes when no chunk clears the threshold and the answer refuses. An in-domain unanswerable case passes when the answer refuses. The LLM judge uses the full document, question and answer. It scores 1 to 5. A clear refusal scores 5. The judge is a separate call, so its failure does not change the case pass result.

**Current run:**

- Hit rate: 27/27.
- Precision@4: 0.306.
- Recall@4: 1.000.
- MRR@4: 1.000.
- nDCG@4: 0.997.
- Abstention: 6/6.
- Case pass: 33/33.
- Judge mean: 5.00/5 over 32 of 33 answers. One judge call returned no usable score.

**Why not BLEU or ROUGE:** Those metrics compare n-gram overlap with one reference. A correct paraphrase can score low. Copied wrong wording can score high. They fit short fixed answers such as a date or amount. They do not fit open answers here, so the eval uses retrieval metrics, exact pass rules and an LLM judge.

**How these scores compare with public benchmarks:** They are not comparable with BEIR, MS MARCO or similar benchmarks. This eval uses one small 20-chunk document and 33 hand-written cases. Public benchmarks have many documents, many distractors and thousands of queries. The high scores show that retrieval works on this document and that changes do not cause obvious regressions. They do not prove general retrieval quality. A larger corpus with distractors would give a harder and more honest benchmark.

**Two caveats on the numbers:** Precision@4 divides by 4 by definition, so one relevant chunk per question gives 0.25. The judge uses the same model as the app, so its 5.00/5 is a weak signal, not a calibrated measure. The missing judge score also shows that judge calls can fail without failing a case.

**Why the eval earns its keep:** It found the paragraph-boundary bug described in Section 2. The correct chunk moved from 0.206 to 0.618 after the fix. The eval is a regression check for chunking, retrieval and threshold changes.

## 8. Known limits and next steps
Current limits:

- One document per session. Retrieval does not cross documents.
- No reranker and no BM25 fusion. Keyword search uses exact substring matching only.
- The 0.25 threshold is hard-coded. Tool schemas do not enforce a range on `top_k`.
- HNSW is approximate. This is fine for one small document.
- No OCR for image-only PDFs. The upload limit is 5 MB.
- The preview LLM reads only the first 24,000 characters. Later pages can lack preview metadata.
- No chunk or page citations. Confidence is model-reported.
- The rolling summary is lossy. Sessions live only in one browser, capped at three.
- The eval uses one small document. The judge uses the same model and has one missing score.

Reasonable next steps:

1. Grow the eval to many documents and add distractor chunks. Report the same metrics on that harder set.
2. Add a reranker over a larger candidate pool, then measure the gain in nDCG@K and latency.
3. Add header-aware chunk prefixes so a retrieved passage keeps its section or clause label.
4. Add a second judge model or a small human review set to check judge agreement.
5. Bound `top_k` in the tool schema and tune the threshold against the larger eval.

## Interview follow-ups: short, honest answers
**“Why did you change chunking?”** Fixed word windows mixed unrelated topics. The eval showed a payment and security merge that pushed the right chunk below the threshold. Paragraph-aware sentence groups fixed it.

**“Why MiniLM and pgvector?”** MiniLM runs locally with no embedding API cost. pgvector keeps vectors in Postgres across restarts and supports transactions and indexed cosine search. The tradeoff is a smaller embedding model and network dependence.

**“Why add keyword search?”** Embeddings miss exact codes, dates and clause numbers. Exact substring search covers those cases. It is not full BM25 fusion.

**“Why no reranker?”** The first version did not need one on this small document. A reranker would need a larger candidate pool and a measured gain in nDCG or answer quality. Add it when the eval shows that ranking is the bottleneck.

**“How do you know the answers are grounded?”** The app injects only retrieved passages, applies a 0.25 threshold and tells the model to refuse when evidence is absent. The eval checks abstention and measures retrieval. This is not proof. The judge is the same model, and the app has no citation check.

**“Why a stateless server?”** A stateless server survives restarts and works across instances. The browser owns chat state. The server stores only the vector index. The tradeoff is browser-local history and a client-driven summary state.

**“What would you improve first?”** Grow the eval to multiple documents with distractors. Then test reranking and a better judge. On the RAG path, add citations and header-aware chunk prefixes.

## Glossary
- **Chunk:** A small passage that the app embeds and retrieves.
- **Embedding:** A vector that represents the meaning of text.
- **Cosine similarity:** A similarity score based on the angle between two vectors. Normalized vectors make it equal to a dot product.
- **Top-k:** The k nearest chunks returned for a query.
- **HNSW:** An approximate nearest-neighbour index. It trades a little recall for speed and memory.
- **Threshold:** The minimum similarity for a chunk to count as relevant.
- **Grounding:** Constraining the answer to retrieved context.
- **Abstention:** A refusal when the document does not contain the answer.
- **Rolling summary:** A short summary of old turns that leave the context window.
