/**
 * Retrieval eval harness.
 *
 * Measures whether RAG retrieval returns the *right* passages, as a number,
 * instead of eyeballing answers. This is what lets you tune chunk size, the
 * embedding model, or the relevance threshold with evidence rather than vibes,
 * and catch regressions when you change one of them.
 *
 * Run:  npm run eval:rag
 *
 * How it works:
 *  - A self-contained sample document is chunked, embedded, and indexed.
 *  - A hand-written golden set maps a question -> markers that MUST appear in
 *    at least one retrieved chunk (substring match is robust to chunk
 *    boundaries, unlike exact chunk equality).
 *  - One negative case checks the grounding guardrail: a question with no
 *    answer in the document should retrieve nothing above the relevance
 *    threshold.
 *  - Output is a hit-rate, e.g. "Retrieval hit-rate: 7/8 (87.5%)".
 */
import { buildIndex, semanticSearch } from "./vector-store";
import { chunkText } from "./chunker";

// Mirrors RELEVANCE_THRESHOLD in tools.ts — below this a chunk is "not relevant".
const RELEVANCE_THRESHOLD = 0.25;
// Matches agent.ts: what the app actually retrieves per question.
const TOP_K = 4;

const SAMPLE_DOCUMENT = `
Northwind Vendor Onboarding Policy
Version 4.2, effective 1 January 2026, owner: Procurement Operations.

Scope: this policy covers all external suppliers that invoice Northwind for
goods or services above 10,000 USD in any rolling twelve month period.
Suppliers below that threshold follow the simplified onboarding track.

Approval: the vendor manager prepares the onboarding packet. The controller
approves it for spend between 10,000 and 50,000 USD. The chief financial
officer approves any commitment above 50,000 USD. Legal reviews every contract
that includes a data processing clause.

Termination: either party may end the agreement with 30 days written notice.
A breach of the security schedule allows immediate termination, with no notice
period and no refund of prepaid fees.

Data retention: supplier invoices, purchase orders and approval records are
kept for 7 years. Personal data collected during onboarding is deleted 90 days
after the supplier record closes. Backups rotate every night and are kept for
35 days.

Payment: invoices are paid 45 days from the invoice date. A 2 percent early
payment discount applies if the invoice is settled within 10 days.

Security: suppliers that process personal data must provide a completed
security questionnaire and an annual penetration test summary. Access to
Northwind systems is granted through single sign-on only, and is reviewed
every quarter.
`;

interface GoldenCase {
  question: string;
  /** At least one of these (case-insensitive) must appear in a top-k chunk. */
  expectIncludes?: string[];
  /** If true, retrieval should return NOTHING above the threshold. */
  expectNoMatch?: boolean;
}

const GOLDEN: GoldenCase[] = [
  { question: "How much notice is needed to end the agreement?", expectIncludes: ["30 days"] },
  { question: "Who approves a spend of 40,000 USD?", expectIncludes: ["controller"] },
  { question: "When do invoices get paid?", expectIncludes: ["45 days", "invoice date"] },
  { question: "How long are invoices and approval records kept?", expectIncludes: ["7 years"] },
  { question: "After how long is personal data deleted?", expectIncludes: ["90 days", "personal data"] },
  { question: "Which suppliers must provide a security questionnaire?", expectIncludes: ["security questionnaire"] },
  { question: "What happens to suppliers below 10,000 USD?", expectIncludes: ["simplified onboarding"] },
  // Negative case — tests the grounding guardrail, not retrieval recall.
  // Off-topic on purpose. Note: a question that shares the document's subject
  // but is not answered (e.g. "how many employees?") still scores ~0.45, so the
  // threshold cannot catch it — the model's reading of the passages does.
  { question: "What is the current share price on the stock exchange?", expectNoMatch: true },
];

async function main() {
  const sessionId = "eval";
  // Matches the app default from chunker.ts; this is the tunable the eval
  // exists to compare, so change it here to test a different chunk size.
  const chunks = chunkText(SAMPLE_DOCUMENT);
  await buildIndex(sessionId, chunks);
  console.log(`Indexed ${chunks.length} chunks. Running ${GOLDEN.length} cases (top_k=${TOP_K}).\n`);

  let passed = 0;

  for (const c of GOLDEN) {
    const results = await semanticSearch(sessionId, c.question, TOP_K);
    const topScore = results[0]?.score ?? 0;
    const relevant = results.filter((r) => r.score >= RELEVANCE_THRESHOLD);

    let pass: boolean;
    let detail: string;

    if (c.expectNoMatch) {
      pass = relevant.length === 0;
      detail = pass
        ? `correctly found nothing relevant (top score ${topScore.toFixed(3)})`
        : `LEAK: returned ${relevant.length} chunk(s) above threshold (top ${topScore.toFixed(3)})`;
    } else {
      const haystack = relevant.map((r) => r.text.toLowerCase()).join(" \n ");
      const hit = (c.expectIncludes ?? []).find((m) => haystack.includes(m.toLowerCase()));
      pass = Boolean(hit);
      detail = pass
        ? `found "${hit}" (top score ${topScore.toFixed(3)})`
        : `MISS: none of [${(c.expectIncludes ?? []).join(", ")}] in top-${TOP_K} (top ${topScore.toFixed(3)})`;
    }

    if (pass) passed++;
    console.log(`${pass ? "✅ PASS" : "❌ FAIL"}  ${c.question}\n        ${detail}\n`);
  }

  const pct = ((passed / GOLDEN.length) * 100).toFixed(1);
  console.log(`Retrieval hit-rate: ${passed}/${GOLDEN.length} (${pct}%)`);
  if (passed < GOLDEN.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
