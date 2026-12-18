/**
 * RAG eval harness: retrieval ranking metrics plus an LLM answer judge.
 *
 * Run:  npm run eval:rag
 *
 * How it works:
 *  - A fixed sample document is chunked, embedded, and indexed.
 *  - A hand-written golden set maps a question -> markers. A chunk is relevant
 *    when it contains any marker. Markers are substrings, so the labels survive
 *    a chunk-size change, unlike fixed chunk ids.
 *  - Metrics at K=4, the value the app uses:
 *      Precision@K  relevant chunks in the top K / K
 *      Recall@K     relevant chunks in the top K / all relevant chunks
 *      MRR@K        1 / rank of the first relevant chunk
 *      nDCG@K       DCG@K / ideal DCG@K, binary relevance
 *      Hit@K        at least one relevant chunk in the top K
 *  - Metrics use only chunks above the relevance threshold, because those are
 *    the chunks that reach the model.
 *  - Unanswerable cases come in two kinds:
 *      off-topic: no chunk should pass the threshold, and the answer must refuse
 *      in-domain: retrieval may return chunks, but the answer must still refuse
 *  - Each answer also gets an LLM judge score from 1 to 5. The judge sees the
 *    full document, the question and the answer. It is the same model as the
 *    app, so treat the score as a signal, not a calibrated measure.
 *
 * Notes:
 *  - Precision@K divides by K by definition. One relevant chunk per question
 *    gives 0.25, not 1.0. That is the metric, not a bug.
 *  - The answer path runs the real agent, so the eval makes several LLM calls
 *    per case. Expect minutes, not seconds.
 */
import { buildIndex, semanticSearch } from "./vector-store";
import { chunkText } from "./chunker";
import { chatWithRetry, MODEL } from "../openai";
import { processChat } from "../agent";
import type { Message } from "../../types";

// Mirrors RELEVANCE_THRESHOLD in tools.ts — below this a chunk is "not relevant".
const RELEVANCE_THRESHOLD = 0.25;
// Matches agent.ts: what the app actually retrieves per question.
const TOP_K = 4;

const SAMPLE_DOCUMENT = `
Northwind Vendor Onboarding Policy
Version 5.0, effective 1 February 2027, owner: Procurement Operations.

Scope: this policy covers all external suppliers that invoice Northwind for goods or services above 10,000 USD in any rolling twelve month period. Suppliers below that threshold follow the simplified onboarding track.

Approval: the vendor manager prepares the onboarding packet. The controller approves spend between 10,000 and 50,000 USD. The chief financial officer approves any commitment above 50,000 USD. Legal reviews every contract that includes a data processing clause.

Termination: either party may end the agreement with 30 days written notice. A breach of the security schedule allows immediate termination, with no notice period and no refund of prepaid fees. Termination for convenience requires payment of all invoices issued before the notice date.

Data retention: supplier invoices, purchase orders and approval records are kept for 7 years. Personal data collected during onboarding is deleted 90 days after the supplier record closes. Backups rotate every night and are kept for 35 days.

Payment: invoices are paid 45 days from the invoice date. A 2 percent early payment discount applies if the invoice is settled within 10 days. Late payment interest accrues at 1.5 percent per month. Invoices above 100,000 USD require a copy of the purchase order.

Security: suppliers that process personal data must provide a completed security questionnaire and an annual penetration test summary. Access to Northwind systems is granted through single sign-on only, and is reviewed every quarter. Multi-factor authentication is mandatory for all administrative accounts.

Breach notification: a supplier must report a suspected data breach to the security desk within 72 hours of discovery. The report must name the affected systems and the estimated number of records. A written root cause analysis is due within 30 days.

Insurance: suppliers must carry general liability cover of at least 2,000,000 USD and cyber liability cover of at least 1,000,000 USD. Certificates of insurance are renewed each year by 31 January. Subcontractors must hold the same cover.

Subcontractors: a supplier must name every subcontractor that handles personal data before work starts. Northwind can reject a subcontractor without a reason. The supplier remains responsible for the subcontractor's compliance with this policy.

Business continuity: a critical supplier must keep a tested continuity plan and run one recovery test each year. The test report is sent to Procurement Operations within 14 days. Critical suppliers are notified in writing when they are classified as critical.

Audit: Northwind may audit a supplier once each year with 10 business days written notice. Audits cover access logs, training records and incident reports. The supplier must close critical findings within 60 days.

Training: every supplier employee who handles personal data must complete privacy training within 30 days of starting work. Refresher training is required every year. Training completion records are kept for the life of the contract.

Invoices and tax: each invoice must show the purchase order number, the tax registration number and a single currency. Invoices in more than one currency are returned unpaid. Credit notes must reference the original invoice number.

Contacts: the vendor manager is the first contact for onboarding questions. The security desk handles breach reports and access requests. Disputes are escalated to the Procurement Operations directorate.
`;

interface GoldenCase {
  question: string;
  /** A chunk is relevant when it contains any of these (case-insensitive). */
  expectIncludes?: string[];
  /** Off-topic: no chunk above the threshold, and the answer must refuse. */
  expectNoMatch?: boolean;
  /** No answer in the document, but retrieval may return chunks. */
  expectAbstain?: boolean;
}

const GOLDEN: GoldenCase[] = [
  // Single-chunk facts.
  { question: "How much notice is needed to end the agreement?", expectIncludes: ["30 days written notice"] },
  { question: "Who approves a spend of 40,000 USD?", expectIncludes: ["controller approves"] },
  { question: "Who approves a commitment above 50,000 USD?", expectIncludes: ["chief financial officer"] },
  { question: "When do invoices get paid?", expectIncludes: ["45 days from the invoice date"] },
  { question: "What early payment discount is offered?", expectIncludes: ["2 percent early payment discount"] },
  { question: "How long are invoices and approval records kept?", expectIncludes: ["kept for 7 years"] },
  { question: "After how long is personal data deleted?", expectIncludes: ["90 days after the supplier record closes"] },
  { question: "Which suppliers must provide a security questionnaire?", expectIncludes: ["security questionnaire"] },
  { question: "What authentication is required for administrative accounts?", expectIncludes: ["multi-factor authentication"] },
  { question: "How fast must a supplier report a data breach?", expectIncludes: ["72 hours of discovery"] },
  { question: "What must the breach report contain?", expectIncludes: ["affected systems"] },
  { question: "When is a root cause analysis due?", expectIncludes: ["root cause analysis"] },
  { question: "What insurance cover must suppliers carry?", expectIncludes: ["general liability cover", "cyber liability cover"] },
  { question: "When must insurance certificates be renewed?", expectIncludes: ["31 January"] },
  { question: "Who is responsible for a subcontractor's compliance?", expectIncludes: ["remains responsible"] },
  { question: "How often must a critical supplier run a recovery test?", expectIncludes: ["recovery test each year"] },
  { question: "How much notice does an audit require?", expectIncludes: ["10 business days written notice"] },
  { question: "How long does a supplier have to close critical audit findings?", expectIncludes: ["close critical findings within 60 days"] },
  { question: "What training must supplier employees complete?", expectIncludes: ["privacy training"] },
  { question: "What must every invoice show?", expectIncludes: ["tax registration number", "single currency"] },
  { question: "What is the retention period for records and backups?", expectIncludes: ["kept for 7 years", "35 days"] },

  // Multi-chunk questions: two markers in two different chunks.
  { question: "What are the termination rules for breach and for convenience?", expectIncludes: ["security schedule", "termination for convenience"] },
  { question: "What are the insurance and subcontractor requirements?", expectIncludes: ["cyber liability cover", "reject a subcontractor"] },
  { question: "What are the breach notification and audit requirements?", expectIncludes: ["security desk within 72 hours", "10 business days written notice"] },
  { question: "Who approves spend and what is the scope threshold?", expectIncludes: ["controller approves", "10,000 USD"] },
  { question: "What are the payment terms and the rule for invoices above 100,000 USD?", expectIncludes: ["45 days from the invoice date", "100,000 USD"] },
  { question: "What training is required and who handles onboarding questions?", expectIncludes: ["privacy training", "vendor manager is the first contact"] },

  // Off-topic: no chunk should pass the threshold, and the answer must refuse.
  { question: "What is the current share price on the stock exchange?", expectNoMatch: true },
  { question: "Who won the football world cup?", expectNoMatch: true },
  { question: "What is the weather in London today?", expectNoMatch: true },

  // In-domain but unanswered: retrieval may return chunks, the answer must refuse.
  { question: "How many employees work at Northwind?", expectAbstain: true },
  { question: "What is the salary of the chief financial officer?", expectAbstain: true },
  { question: "Does the policy cover travel expenses for supplier staff?", expectAbstain: true },
];

interface Ranked {
  index: number;
  score: number;
}

interface RankingMetrics {
  precision: number;
  recall: number;
  mrr: number;
  ndcg: number;
  hit: boolean;
  hits: number;
}

/** Chunk indices that contain at least one expected marker. */
function relevantIndices(chunks: string[], markers: string[]): Set<number> {
  const indices = new Set<number>();
  chunks.forEach((chunk, i) => {
    const lower = chunk.toLowerCase();
    if (markers.some((m) => lower.includes(m.toLowerCase()))) indices.add(i);
  });
  return indices;
}

function rankMetrics(ranked: Ranked[], relevant: Set<number>, k: number): RankingMetrics {
  const top = ranked.slice(0, k);
  let hits = 0;
  let firstRank = 0;
  let dcg = 0;

  top.forEach((item, i) => {
    if (!relevant.has(item.index)) return;
    hits++;
    if (firstRank === 0) firstRank = i + 1;
    // Binary relevance: gain 1, discount log2(rank + 1).
    dcg += 1 / Math.log2(i + 2);
  });

  const idealCount = Math.min(relevant.size, k);
  let idcg = 0;
  for (let i = 0; i < idealCount; i++) idcg += 1 / Math.log2(i + 2);

  return {
    precision: hits / k,
    recall: relevant.size === 0 ? 0 : hits / relevant.size,
    mrr: firstRank === 0 ? 0 : 1 / firstRank,
    ndcg: idcg === 0 ? 0 : dcg / idcg,
    hit: hits > 0,
    hits,
  };
}

/** Ask the model to grade one answer. Returns null when the answer is unusable. */
async function judgeAnswer(
  question: string,
  answer: string,
): Promise<{ score: number; reason: string } | null> {
  try {
    const response = await chatWithRetry({
      model: MODEL,
      temperature: 0,
      max_tokens: 400,
      messages: [
        {
          role: "system",
          content: `You grade answers about a document. Use the document as the only source of truth.
Score 1 to 5:
5 = correct, directly supported, and answers the question
4 = correct with a minor gap or extra detail
3 = partly correct or vague
2 = mostly wrong or unsupported
1 = wrong, invented, or misses the question
When the document does not contain the answer, a clear refusal scores 5.
Return ONLY JSON: {"score": 1-5, "reason": "max 12 words"}`,
        },
        {
          role: "user",
          content: `DOCUMENT:\n${SAMPLE_DOCUMENT}\n\nQUESTION: ${question}\n\nANSWER: ${answer}\n\nGrade:`,
        },
      ],
    });

    const content = response.choices[0]?.message?.content;
    if (!content) return null;

    let json = content.trim();
    const fence = json.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence) json = fence[1].trim();

    const parsed = JSON.parse(json) as { score?: unknown; reason?: unknown };
    const score = Math.round(Number(parsed.score));
    if (!Number.isFinite(score) || score < 1 || score > 5) return null;

    return { score, reason: String(parsed.reason ?? "").trim() };
  } catch (err) {
    console.error("Judge failed:", err);
    return null;
  }
}

/** The prompt requires this wording when the document has no answer. */
function isAbstention(answer: string): boolean {
  return /not mentioned|does not mention|no information|not stated|not provided/i.test(answer);
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

async function main() {
  const sessionId = "eval";
  // Matches the app default from chunker.ts; this is the tunable the eval
  // exists to compare, so change it here to test a different chunk size.
  const chunks = chunkText(SAMPLE_DOCUMENT);
  await buildIndex(sessionId, chunks);

  const positives = GOLDEN.filter((c) => !c.expectNoMatch && !c.expectAbstain);
  const offTopic = GOLDEN.filter((c) => c.expectNoMatch);
  const inDomain = GOLDEN.filter((c) => c.expectAbstain);

  console.log(
    `Indexed ${chunks.length} chunks. ${GOLDEN.length} cases: ${positives.length} answerable, ${offTopic.length} off-topic, ${inDomain.length} in-domain unanswerable. (top_k=${TOP_K}, threshold=${RELEVANCE_THRESHOLD})\n`,
  );

  const chunkIndex = new Map(chunks.map((c, i) => [c, i] as const));

  const precision: number[] = [];
  const recall: number[] = [];
  const mrr: number[] = [];
  const ndcg: number[] = [];
  const hits: number[] = [];
  const judgeScores: number[] = [];

  let passed = 0;
  let abstentions = 0;

  for (const [caseIndex, c] of GOLDEN.entries()) {
    const started = Date.now();

    const results = await semanticSearch(sessionId, c.question, TOP_K);
    const ranked: Ranked[] = results
      .filter((r) => r.score >= RELEVANCE_THRESHOLD)
      .map((r) => ({ index: chunkIndex.get(r.text) ?? -1, score: r.score }))
      .filter((r) => r.index >= 0);
    const topScore = results[0]?.score ?? 0;

    // Run the real answer path. Silence its prompt dump so the report stays readable.
    const messages: Message[] = [
      { role: "user", content: c.question, timestamp: Date.now() },
    ];
    const originalLog = console.log;
    let answer = "";
    try {
      console.log = () => {};
      const result = await processChat({
        sessionId,
        documentName: "Northwind Vendor Onboarding Policy",
        messages,
        summarizedCount: 0,
      });
      answer = result.output.answer;
    } finally {
      console.log = originalLog;
    }

    const judged = await judgeAnswer(c.question, answer);
    if (judged) judgeScores.push(judged.score);

    console.log(`#${caseIndex + 1} ${c.question}`);
    console.log(
      `   answer: ${answer.replace(/\s+/g, " ").slice(0, 160)}${answer.length > 160 ? "…" : ""}`,
    );

    if (c.expectNoMatch || c.expectAbstain) {
      const abstained = isAbstention(answer);
      if (abstained) abstentions++;

      if (c.expectNoMatch) {
        const clean = ranked.length === 0;
        if (clean && abstained) passed++;
        console.log(
          `   retrieval: ${clean ? "no chunk above threshold" : `returned ${ranked.length} chunk(s) above threshold`} (top ${topScore.toFixed(3)})`,
        );
      } else {
        if (abstained) passed++;
        console.log(
          `   retrieval: returned ${ranked.length} chunk(s) above threshold (top ${topScore.toFixed(3)}); pass rule is the refusal only`,
        );
      }
      console.log(`   abstention: ${abstained ? "refused correctly" : "did not refuse"}`);
    } else {
      const relevant = relevantIndices(chunks, c.expectIncludes ?? []);
      const m = rankMetrics(ranked, relevant, TOP_K);
      precision.push(m.precision);
      recall.push(m.recall);
      mrr.push(m.mrr);
      ndcg.push(m.ndcg);
      hits.push(m.hit ? 1 : 0);
      if (m.hit) passed++;

      console.log(
        `   retrieval: P@${TOP_K}=${m.precision.toFixed(2)} R@${TOP_K}=${m.recall.toFixed(2)} MRR=${m.mrr.toFixed(2)} nDCG=${m.ndcg.toFixed(2)} hit=${m.hit ? "yes" : "NO"} (relevant ${relevant.size}, returned ${ranked.length}, top ${topScore.toFixed(3)})`,
      );
    }

    console.log(
      judged
        ? `   judge: ${judged.score}/5 — ${judged.reason}`
        : `   judge: unavailable`,
    );
    console.log(`   time: ${Date.now() - started}ms\n`);
  }

  const unanswerable = offTopic.length + inDomain.length;
  console.log("=".repeat(60));
  console.log(`Retrieval (${positives.length} answerable cases, k=${TOP_K})`);
  console.log(`  Hit rate      ${hits.reduce((a, b) => a + b, 0)}/${positives.length}`);
  console.log(`  Precision@${TOP_K}  ${mean(precision).toFixed(3)}`);
  console.log(`  Recall@${TOP_K}     ${mean(recall).toFixed(3)}`);
  console.log(`  MRR@${TOP_K}        ${mean(mrr).toFixed(3)}`);
  console.log(`  nDCG@${TOP_K}       ${mean(ndcg).toFixed(3)}`);
  console.log(
    `  Note: P@${TOP_K} divides by ${TOP_K}. One relevant chunk per question gives ${(1 / TOP_K).toFixed(2)}.`,
  );
  console.log(`Abstention      ${abstentions}/${unanswerable}`);
  console.log(
    judgeScores.length
      ? `LLM judge       ${mean(judgeScores).toFixed(2)}/5 over ${judgeScores.length} answers`
      : `LLM judge       unavailable`,
  );
  console.log(`Case pass       ${passed}/${GOLDEN.length}`);
  console.log("=".repeat(60));

  if (passed < GOLDEN.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
