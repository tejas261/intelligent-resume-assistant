export interface ChunkOptions {
  /** Max chunk size in words. */
  size?: number;
}

/**
 * Split text into chunks that respect the document's own structure.
 *
 * Paragraphs are the author's topic boundaries, so a chunk never spans two of
 * them. Inside a paragraph, sentences are grouped up to `size` words: a sentence
 * is the smallest self-contained claim, so grouping by sentence keeps one topic
 * per chunk.
 *
 * Merging across boundaries does real damage. Before this, a payment sentence
 * and an unrelated security sentence landed in one 40-word chunk, and that chunk
 * scored 0.206 against "which suppliers must provide a security questionnaire?"
 * while a wrong chunk scored 0.322 — the right answer fell below the relevance
 * threshold.
 */
export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  const { size = 40 } = opts;

  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  return paragraphs.flatMap((paragraph) => chunkParagraph(paragraph, size));
}

function chunkParagraph(paragraph: string, size: number): string[] {
  const sentences = paragraph
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean);

  const chunks: string[] = [];
  let current: string[] = [];
  let words = 0;

  const flush = () => {
    if (current.length) chunks.push(current.join(" "));
    current = [];
    words = 0;
  };

  for (const sentence of sentences) {
    const parts = sentence.split(" ");
    // A table row or a list has no sentence breaks, so an oversized "sentence"
    // is hard-split as a last resort.
    if (parts.length > size) {
      flush();
      // Hard-split a block that arrives as one long line (a bullet list or a
      // PDF paragraph that lost its line breaks). A single line is the only
      // boundary left, so start each piece there.
      for (let i = 0; i < parts.length; i += size) {
        chunks.push(parts.slice(i, i + size).join(" "));
      }
      continue;
    }
    if (words + parts.length > size) flush();
    current.push(sentence);
    words += parts.length;
  }
  flush();

  return chunks;
}
