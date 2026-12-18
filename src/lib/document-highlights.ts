/**
 * Pull a few facts out of a document without an LLM call, for the side panel.
 *
 * Heuristics only: frequent terms, dates and money. They are cheap and they
 * never fail, but they are shallow. A document with no repeated term or no date
 * simply shows fewer badges.
 */
export interface Highlights {
  terms: string[];
  dates: string[];
  amounts: string[];
}

const STOPWORDS = new Set(
  `the and for that with this from have has had not are was were you your they
   their them then than when what which while where who whom how all any each
   into over under more most such only also been being both but can could may
   might must shall should will would about after before during between within
   without through above below other some very same own just per via use used
   using its it's there here these those our out off`
    .split(/\s+/)
    .filter(Boolean)
);

function unique(items: string[]): string[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = item.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function extractHighlights(
  text: string,
  documentName: string
): Highlights {
  // Words from the filename carry no information: the title already shows them.
  const fromName = new Set(documentName.toLowerCase().match(/[a-z][a-z'-]{3,}/g) ?? []);
  const counts = new Map<string, number>();

  for (const word of text.toLowerCase().match(/[a-z][a-z'-]{3,}/g) ?? []) {
    if (STOPWORDS.has(word) || fromName.has(word)) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }

  const terms = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([word]) => word);

  const dates = unique(
    text.match(
      /\b(?:\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}|\d{4}-\d{2}-\d{2}|q[1-4]\s+\d{4})\b/gi
    ) ?? []
  ).slice(0, 8);

  const amounts = unique(
    text.match(/\b\d[\d,]*(?:\.\d+)?\s*(?:usd|eur|gbp|inr|percent|%)/gi) ?? []
  ).slice(0, 8);

  return { terms, dates, amounts };
}
