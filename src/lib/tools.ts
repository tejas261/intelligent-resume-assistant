import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { semanticSearch, keywordSearch } from "./rag/vector-store";

export const toolDefinitions: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "semantic_search",
      description:
        "Search the uploaded document by meaning (embeddings + vector similarity). Use this for open-ended or conceptual questions where your wording may differ from the document's.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "The natural-language query to search for.",
          },
          top_k: {
            type: "number",
            description: "Number of passages to retrieve (default 4).",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "keyword_search",
      description:
        "Find the exact string in the document. Use this for names, identifiers, codes, dates or clause numbers, which embeddings often miss.",
      parameters: {
        type: "object",
        properties: {
          term: {
            type: "string",
            description: "Literal text to look for, case-insensitive.",
          },
          top_k: {
            type: "number",
            description: "Number of matching passages to return (default 4).",
          },
        },
        required: ["term"],
      },
    },
  },
];

// Minimum similarity for a retrieved chunk to count as relevant. Below this the
// model is told nothing was found, so its "not mentioned" guardrail rests on
// retrieval rather than a guess.
export const RELEVANCE_THRESHOLD = 0.25;

export interface ToolContext {
  sessionId: string;
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<string> {
  switch (name) {
    case "semantic_search": {
      const results = await semanticSearch(
        ctx.sessionId,
        args.query as string,
        (args.top_k as number) ?? 4
      );
      const relevant = results.filter((r) => r.score >= RELEVANCE_THRESHOLD);
      if (relevant.length === 0) {
        return JSON.stringify({
          results: [],
          note: "No sufficiently relevant passages found in the document for this query.",
        });
      }
      return JSON.stringify({
        results: relevant.map((r) => ({
          text: r.text,
          score: Number(r.score.toFixed(3)),
        })),
      });
    }
    case "keyword_search": {
      const hits = await keywordSearch(
        ctx.sessionId,
        args.term as string,
        (args.top_k as number) ?? 4
      );
      if (hits.length === 0) {
        return JSON.stringify({
          results: [],
          note: `The document does not contain the string "${args.term}".`,
        });
      }
      return JSON.stringify({ results: hits.map((text) => ({ text })) });
    }
    default:
      return JSON.stringify({ error: "Unknown tool" });
  }
}
