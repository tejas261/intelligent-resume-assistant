import { chatWithRetry, MODEL } from "./openai";
import { DocumentMetaSchema } from "./schemas";
import type { DocumentMeta } from "@/types";

// The preview needs the first pages, not the whole file. About 6k tokens.
const MAX_CHARS = 24_000;

/**
 * Extract preview metadata from a document with one LLM call. Returns null
 * when the model answer is unusable, so upload never fails on this step.
 */
export async function structureDocument(
  rawText: string,
): Promise<DocumentMeta | null> {
  try {
    const response = await chatWithRetry({
      model: MODEL,
      temperature: 0,
      messages: [
        {
          role: "system",
          content: `You extract a structured preview from a document. Return ONE JSON object:
{
  "title": "document title, or a short descriptive title if none is written",
  "subtitle": "author, organisation, document type or date, or null",
  "summary": "2 or 3 sentences, at most 60 words, saying what the document is about",
  "topics": ["up to 12 key topics, skills, entities or themes, short"],
  "highlights": [{ "label": "short name of a key fact", "detail": "its value or meaning" }],
  "dates": ["up to 6 important dates or deadlines, as written"],
  "figures": ["up to 6 key amounts, numbers or limits, as written"]
}
Rules:
- Use only facts found in the document.
- Up to 5 highlights. Pick the facts a reader needs first.
- Use empty arrays when nothing applies, and null for an empty subtitle or summary.
- Return ONLY valid JSON. No markdown and no text around it.`,
        },
        { role: "user", content: rawText.slice(0, MAX_CHARS) },
      ],
    });

    const content = response.choices[0]?.message?.content;
    if (!content) return null;

    let jsonStr = content.trim();
    const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) jsonStr = jsonMatch[1].trim();

    return DocumentMetaSchema.parse(JSON.parse(jsonStr));
  } catch (err) {
    console.error("Document preview extraction failed:", err);
    return null;
  }
}
