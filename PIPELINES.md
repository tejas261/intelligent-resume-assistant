# RAG Design — Interview Notes

This document explains the retrieval-augmented generation (RAG) design.
It covers each stage, each decision, the reason, and the alternatives.
It leaves out framework and hosting details.
The content matches the current code.

---

## 1. The system in one paragraph

A user uploads one document. The app splits it into chunks, embeds each chunk, and stores the vectors.
On each question, the app embeds the question, retrieves the nearest chunks, and puts them in the model prompt.
The model answers only from those chunks.
The app keeps a short conversation window and a rolling summary.
It measures retrieval quality with a fixed question set.

**Scope decision**: one document per session, not a corpus.

- **Why**: a user asks about the file in front of them.
  One document makes scoping trivial, and the answer can cite the whole source.
- **Alternative rejected**: multi-document search. It needs a document filter, a citation format, and a ranking rule across files. The product does not need it.
- **Trade-off**: the design does not scale to a knowledge base. The chunk and retrieval stages would stay, but scoping and ranking would change.

---

## 2. End-to-end flow

```
INGESTION (once per document)
  text
   |  split on paragraphs, then sentences
   v
  chunks (about 40 words each)
   |  embed locally, 384 dimensions, normalized
   v
  vectors  ->  vector table, one row per chunk, scoped by session
               HNSW index, cosine distance

QUERY (once per turn)
  question
   |  short follow-up? merge with the previous question
   v
  query text
   |  embed with the same model
   v
  top-4 nearest chunks  ->  drop scores below 0.25
   |  plus exact keyword matches when the model asks
   v
  prompt = rules + document title + summary + chunks + question
   |
   v
  model  ->  tool call? (max 2 rounds)  ->  final JSON answer
   |
   v
  answer + confidence + source + missing items
```

---

## 3. Chunking

### 3.1 Split on paragraph boundaries first

**Decision**: a chunk never spans two paragraphs.

**Why**: a paragraph is the author's own topic boundary.
Merging across it mixes two topics in one vector.

**Evidence**: a payment sentence and a security sentence shared one chunk.
The correct chunk scored 0.206 against "which suppliers must provide a security questionnaire?".
A wrong chunk scored 0.322.
The answer fell below the relevance threshold and retrieval failed.
After the split, the correct chunk scored 0.618.

**Alternatives rejected**

- Fixed word windows: they caused the merge above.
- Line-based split: a PDF loses line breaks, so one line can hold a whole page.
- LLM-based semantic split: one call per document, plus variance between runs.

### 3.2 Group sentences inside a paragraph

**Decision**: split after `.`, `!` or `?`, then group sentences up to 40 words.

**Why**: a sentence is the smallest complete claim.
A group of sentences keeps one topic and enough context for a match.

**Alternatives rejected**

- One sentence per chunk: too little context, so a pronoun loses its subject.
- Whole paragraph per chunk: a long paragraph matches every question weakly.
- Split on every period: breaks `Version 4.2` and abbreviations.

### 3.3 Chunk size of 40 words

**Decision**: 40 words per chunk.

**Why**: it holds one idea and enough surrounding words for a strong match.
On a one-page document it gives about 15 to 20 chunks, so top-4 returns a real subset.

**Alternatives rejected**

- 100 to 200 words: fewer chunks, but each match is blunter, and top-4 covers most of a short document.
- 20 words: many chunks, and context splits across boundaries.
- One chunk for the whole document: every score bunches in a narrow band, so retrieval selects nothing.

**Interview point**: chunk size is the main tunable.
It trades match precision against context loss.
The eval set measures the change, not intuition.

### 3.4 Hard-split an oversized block

**Decision**: cut a block with no sentence break every 40 words.

**Why**: a bullet list or a table row arrives as one long line.
Without the rule, that line becomes one huge chunk.

---

## 4. Embeddings

### 4.1 Local small model, 384 dimensions

**Decision**: `all-MiniLM-L6-v2`, mean pooling, normalized vectors.

**Why**: no API key, no cost per document, and the vectors are unit length.
Unit length makes cosine similarity a clean measure.

**Alternatives rejected**

- A hosted embedding API: a second provider, a key, and a cost per upload.
- A larger local model: slower cold start, and one document does not need it.
- No embeddings: a question rarely uses the words of the document, so keyword search alone fails.

**Trade-off**: a small model is weaker on rare terms and long context.
The hybrid keyword search covers the gap.

### 4.2 The same model for documents and questions

**Decision**: one embedding function for both sides.

**Why**: two different models put vectors in different spaces, so the distance means nothing.

### 4.3 Embed one chunk at a time

**Decision**: sequential embedding, not parallel batches.

**Why**: the model runs on one thread, and a document is small.
Parallel calls add memory pressure without a real speed gain.

**Trade-off**: a very large document is slow.
This is why the upload has a size limit.

---

## 5. Vector store

### 5.1 A vector table with a session key

**Decision**: one table, one row per chunk, scoped by a session id.
Primary key is the session id plus the chunk index.

**Why**: one table holds every document, and each query filters on one session.
This is the usual multi-tenant pattern.

**Alternatives rejected**

- One table per session: schema churn and no shared index.
- One collection per document in a managed vector service: an external service and dead credentials in practice.
- An in-process index: a serverless function loses it on each cold start.

### 5.2 HNSW with cosine distance

**Decision**: an approximate nearest-neighbour index, cosine operator.

**Why**: the index stays fast as rows grow, and cosine matches the normalized vectors.

**Alternatives rejected**

- No index: a full scan per question.
- `ivfflat`: it needs a training step and tuning, and it fits large datasets better than one document.
- Dot product or Euclidean distance: both are valid on normalized vectors, but cosine states the intent.

**Interview point**: HNSW is approximate.
For one document the recall loss is negligible, and the speed gain is real at scale.

### 5.3 Delete and insert in one transaction

**Decision**: replace a session's rows in one transaction.

**Why**: a failed write must not leave half a document.
A shorter new version must not leave old rows behind, because those rows still match questions.

**Alternatives rejected**

- Insert without delete: stale chunks stay and pollute retrieval.
- Upsert only: a shorter document leaves the tail rows.
- Row-by-row writes without a transaction: a partial index looks complete.

### 5.4 Create the schema on first use

**Decision**: the app creates the table and the index when it first needs them.

**Why**: a new database needs no manual step, so a deploy cannot fail on a missing table.

**Alternative rejected**: a migration tool. One table does not justify the setup.

---

## 6. Retrieval

### 6.1 Retrieve before the model call

**Decision**: fetch the top chunks first, then call the model with them.

**Why**: the common question then costs one model call.
The model starts with evidence instead of a blank page.

**Alternatives rejected**

- Let the model call the search tool every turn: two calls per question and higher latency.
- Put the whole document in the prompt: cost grows with the file and focus drops.
- Retrieve after the model asks: same as the first option.

**Trade-off**: a vague question retrieves weak chunks.
The tool loop is the repair path.

### 6.2 Top-4 passages

**Decision**: four chunks per question.

**Why**: enough evidence for a short answer, and still a subset of the document.
The model is told to stay brief, so more passages add noise, not quality.

**Alternatives rejected**

- Top-1: one weak match ends the answer.
- Top-10: more tokens, more distractors, and a higher chance of a wrong fact.
- A fixed token budget instead of a count: harder to reason about and to evaluate.

### 6.3 Relevance threshold of 0.25

**Decision**: drop any chunk below 0.25 and tell the model that nothing was relevant.

**Why**: the "not in the document" guardrail must rest on retrieval, not on a guess.
On the eval set, real answers score 0.44 to 0.69.
An off-topic question scores 0.157.
The threshold sits below the weakest real match and above the off-topic score.

**Alternatives rejected**

- No threshold: the model sees weak text and answers from it.
- A high threshold such as 0.6: it drops valid matches, because scores depend on wording.
- A threshold alone: a question on the same subject but not answered still scores about 0.45.
  The model must read the passages to reject it.

**Interview point**: a similarity threshold is a filter, not a correctness test.
It removes obvious noise.
It cannot prove that the document answers the question.

### 6.4 Hybrid retrieval: vectors plus exact search

**Decision**: a semantic search tool and a keyword search tool.

**Why**: embeddings miss literal tokens such as a code, a clause number, a date or a name.
An exact substring match finds them.

**Alternatives rejected**

- Vectors only: exact strings score low and often fall below the threshold.
- Keyword only: synonyms and paraphrase fail.
- Full-text index with stemming: a second index and a language configuration for a small gain.

**Interview point**: this is hybrid retrieval at the tool level.
The model chooses the method, so the app needs no fixed fusion weight.

### 6.5 Merge a short follow-up with the previous question

**Decision**: if the question has 6 words or fewer, join it to the previous user question.

**Why**: `and above 50,000?` has no meaning alone.
The joined text finds the right passage.

**Alternatives rejected**

- Search the short text as written: the embedding is noise.
- Ask the model to rewrite the question: one more call per turn.
- Search the whole conversation: the old topics dominate the vector.

### 6.6 Two tool rounds, then a forced answer

**Decision**: at most 2 tool rounds. After that, one final call without tools.

**Why**: retrieval already ran once, so a second search is a repair.
The final call guarantees an answer, so the user never waits on a loop.

**Alternatives rejected**

- One round: the model cannot recover from a vague first query.
- Unlimited rounds: cost and latency grow without a bound.
- No tools: the model cannot retry with better words.

### 6.7 Retrieval returns text and a score

**Decision**: each result carries the chunk text and its score. The score is `1 - cosine distance`.

**Why**: the app filters on the score, and the model can weigh a strong match against a weak one.
The prompt uses text only.

---

## 7. Generation and grounding

### 7.1 The prompt holds evidence, rules and a format

**Decision**: the system prompt contains four parts:

1. The rules: answer from the passages only, say "not mentioned" when the answer is absent, stay brief.
2. The document title.
3. The conversation summary, when one exists.
4. The retrieved passages, numbered.

**Why**: the rules and the evidence sit in one place.
The model cannot separate "what I know" from "what the document says" without an explicit rule.

**Alternatives rejected**

- Rules in the user message: a long user message can push them out of focus.
- No rules: the model answers from general knowledge, which is the main RAG failure.
- Full document in the prompt: cost, and the model paraphrases instead of citing.

### 7.2 A fixed answer format

**Decision**: the model returns JSON with `answer`, `confidence`, `source` and `missing_data`.

**Why**: the UI needs a confidence value and a source label.
`missing_data` makes a refusal explicit and testable.

**Alternatives rejected**

- Plain text: no confidence, no source, and a refusal is hard to detect.
- A second model call to score the answer: cost and latency for a weak signal.
- Native structured output: provider support varies, so a JSON contract is portable.

**Trade-off**: a malformed answer falls back to raw text with confidence 0.5.
The user still sees an answer, but the label is cautious.

### 7.3 Confidence is a model judgement, not a probability

**Decision**: the model sets confidence from a written scale.

**Why**: it separates a direct statement from an inference.
The UI can then warn on a weak answer.

**Interview point**: this number is not calibrated.
It is a label, and the app must not present it as a measured probability.

### 7.4 Temperature 0

**Decision**: no sampling.

**Why**: extraction from a fixed document must not vary between runs.
Tool choice also becomes stable.

**Alternative rejected**: sampling. The same question then calls different tools and cites different chunks.

### 7.5 Model choice

**Decision**: a small, fast model with reliable tool calls.

**Why**: the task is extraction and formatting, not open reasoning.
A larger model gave no quality gain here and sometimes emitted a malformed tool call.

**Alternatives rejected**

- A slow model: up to 20 seconds per question.
- A model that invents tools: the request fails and the user sees an error.
- A larger model by default: higher cost with no measured gain on this task.

### 7.6 Replay past answers as plain text

**Decision**: send earlier answers as text, not as their JSON objects.

**Why**: the wrapper costs about twice the tokens and adds no information.

---

## 8. Conversation context

### 8.1 Window of 6 messages and 4000 characters

**Decision**: the newest messages go to the model as written, up to both limits.

**Why**: two limits stop two different problems.
The message limit stops many short turns.
The character limit stops one huge pasted answer.

**Alternatives rejected**

- Messages only: one long answer can fill the prompt.
- Characters only: many tiny turns can add up.
- Send everything: cost grows with each turn, and focus drops.

### 8.2 Rolling summary

**Decision**: when messages leave the window, compress them into one stored summary.
Limit it to 120 words.

**Why**: a fact from turn 1 must survive turn 20.
The summary changes only when the window moves, so a steady chat costs no extra call.

**Alternatives rejected**

- Trim only: the early facts are lost.
- Summarize every turn: one extra call per question.
- Retrieve from the chat log: a second index and a second retrieval path.

### 8.3 A marker for the covered messages

**Decision**: store a count of the messages that the summary replaces.

**Why**: the next turn must not summarize the same messages again.
A duplicate summary repeats facts and wastes a call.

### 8.4 A failed summary does not block the answer

**Decision**: log the error, keep the old summary, answer the question.

**Why**: the summary is an optimization, not a requirement.

**Trade-off**: after a failure, the oldest facts are missing until the next successful summary.

### 8.5 State lives with the client

**Decision**: the conversation, the summary and the document text stay in the browser.
The server keeps no session.

**Why**: a restart or a second instance cannot lose a chat.
The request carries the full context.

**Alternatives rejected**

- In-memory session map: a restart loses every chat, and a second instance returns 404.
- Server-side session table: a read and a write per turn, and user data on the server.

**Trade-off**: the client sends the summary, so a modified client can steer the answer.
The summary is untrusted input, like the question.

---

## 9. Evaluation

### 9.1 A fixed document and a fixed question set

**Decision**: one policy document and 33 questions.
Twenty-seven questions have expected markers.
Three questions are off-topic.
Three questions are in-domain but not answered by the document.
The eval runs the real answer path and adds an LLM judge.

**Why**: a change to chunking, top-k or the threshold needs a measured result.
The unanswerable questions test the guardrail, not the recall.

**Alternatives rejected**

- A live document: the score changes with the file.
- Manual checks: slow and easy to skip.
- BLEU or ROUGE: n-gram overlap punishes a correct paraphrase and rewards copied wording.

### 9.2 Metrics

**Decision**: measure retrieval and answer quality at K=4.

| Metric | Question it answers |
|---|---|
| Precision@K | How many returned chunks are relevant? |
| Recall@K | How many relevant chunks came back? |
| MRR@K | How early does the first relevant chunk appear? |
| nDCG@K | How good is the whole ranking? |
| Hit@K | Did any relevant chunk come back? |
| Abstention | Did the app refuse an unanswerable question? |
| Judge score | How good is the answer, per an LLM? |

**Why**: one number hides the failure mode.
A hit rate says nothing about ranking order.
Precision and recall separate a narrow miss from a noisy result.

**Alternatives rejected**

- Hit rate only: it cannot show a bad rank or many irrelevant chunks.
- BLEU or ROUGE: they need one reference answer and they punish valid paraphrases.
- A human panel: slow and not repeatable.

### 9.3 Pass rule matches the app

**Decision**: a positive case passes when a relevant chunk appears in the top 4.
An off-topic case passes only when no chunk passes the threshold and the answer refuses.
An in-domain unanswerable case passes when the answer refuses.

**Why**: the eval must measure the settings that run in production.
An early run used top-3 and reported a false failure.

**Alternative rejected**: checking only the top score. The answer may sit at rank 4.

### 9.4 Results

- Hit rate 27/27, Precision@4 0.306, Recall@4 1.000, MRR@4 1.000, nDCG@4 0.997.
- Abstention 6/6. Case pass 33/33.
- Judge mean 5.00/5 over 32 of 33 answers. One judge call returned no usable score.
- The judge is a separate request. A missing judge score does not change the case pass result.
- Precision@4 is close to 0.250, because most questions have one relevant chunk.
- One real failure was found this way: the paragraph merge. The score moved from 0.206 to 0.618 after the fix.

**Interview point**: a fixed eval found a real bug that a manual check missed.
The judge is the same model as the app, so its score is a signal, not a calibrated measure.
These scores are not comparable with BEIR or MS MARCO, because the eval uses one 20-chunk document.

---

## 10. Known limits

1. A scanned PDF fails. The app has no OCR.
2. A question on the same subject but not answered still scores about 0.45.
   The model must reject it by reading the passages.
3. The summary is a lossy compression. A fact can disappear after many turns.
4. Confidence is a label, not a calibrated probability.
5. The chunk size is fixed for every document type.
   A legal contract and a memo would prefer different sizes.
6. One document per session. There is no cross-document ranking.
7. Exact keyword search is case-insensitive substring matching.
   It has no stemming and no synonyms.

---

## 11. Numbers to remember

| Item | Value |
|---|---|
| Chunk size | 40 words |
| Embedding size | 384 dimensions |
| Passages per question | 4 |
| Relevance threshold | 0.25 |
| Tool rounds | 2 |
| Window | 6 messages or 4000 characters |
| Summary limit | 120 words |
| Temperature | 0 |
| Eval set | 8 questions, 7 positive and 1 negative |

---

## 12. Likely interview questions

**"Why not put the whole document in the prompt?"**
A long document costs tokens on every turn and the model loses focus.
Retrieval sends a small, relevant subset.
The trade-off is recall: a bad query returns bad chunks, which is why the eval exists.

**"Why 40-word chunks?"**
It holds one idea and enough context for a match.
It is the main tunable, and the eval measures it.
The paragraph rule matters more than the exact number.

**"Why a threshold at all?"**
It removes obvious noise and lets the app say "not in the document" with evidence.
It cannot prove that the document answers the question.
That judgement stays with the model.

**"How do you stop hallucination?"**
Four layers: retrieved passages only, an explicit refusal rule, a relevance threshold, and an eval case that must return nothing.
The format also asks for `missing_data`, so a refusal is visible.

**"How do you handle a long conversation?"**
A fixed window plus a rolling summary.
The summary changes only when the window moves, so the common turn costs no extra call.

**"How do you know retrieval works?"**
A fixed document, 8 questions and a pass rule that matches production.
It found a real chunking bug that manual checks missed.

**"What would you change first?"**
Measure first. Then try a reranker on the top 10, and a chunk size per document type.
Both are measurable with the same eval.
