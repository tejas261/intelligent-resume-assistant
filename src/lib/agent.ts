import { chatWithRetry, MODEL } from "./openai";
import { toolDefinitions, executeTool, RELEVANCE_THRESHOLD } from "./tools";
import { semanticSearch } from "./rag/vector-store";
import { StructuredOutputSchema } from "./schemas";
import type { StructuredOutput, Message } from "@/types";
import type { RetrievedChunk } from "./rag/vector-store";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

/** Tool rounds before forcing a plain answer. Two is enough: retrieval already ran once. */
const MAX_TOOL_ITERATIONS = 2;

/** Passages retrieved per question. Small on purpose: a subset of the document, not a copy of it. */
const TOP_K = 4;

/**
 * Context window. Recent turns go to the model verbatim; anything older is
 * compressed into one stored summary. Both limits apply, so one huge pasted
 * answer cannot push the prompt up on its own.
 */
const HISTORY_MESSAGES = 6;
const HISTORY_CHARS = 4000;

/**
 * Everything one turn needs, sent by the client. The server keeps no session
 * state, so a restart or a second instance cannot lose a conversation.
 */
export interface ChatContext {
  sessionId: string;
  documentName: string;
  /** Previous turns plus the new question as the last item. */
  messages: Message[];
  summary?: string;
  summarizedCount: number;
}

export interface ChatResult {
  output: StructuredOutput;
  /** Updated summary of the turns that fell out of the window. */
  summary?: string;
  summarizedCount: number;
}

function buildSystemPrompt(
  documentName: string,
  summary: string | undefined,
  passages: RetrievedChunk[],
): string {
  const context = passages.length
    ? passages.map((p, i) => `[${i + 1}] ${p.text}`).join("\n\n")
    : "No passage passed the relevance threshold for this question.";

  const memory = summary
    ? `\nCONVERSATION SUMMARY (older turns):\n${summary}\n`
    : "";

  return `You are a document assistant. You answer questions about the uploaded document, and about nothing else.

RULES:
- Only state facts found in the retrieved passages, the conversation summary, or the document title.
- If the document does not contain the answer, explicitly say "Not mentioned in the document" and list the missing items in missing_data.
- Never answer from general knowledge. Never invent a fact about the document.
- Be brief. Answer in 1-3 sentences (under 60 words) that directly address the question. Quote only the single most relevant detail, and never restate the whole document. The user can ask a follow-up for more.
- Answer from the passages first. If they do not cover the question, the query was probably too vague — that is not the same as the document lacking the data. Call semantic_search once with more specific terms, or keyword_search for an exact name, code or number. Never call more than two tools for one question, and never repeat a search you already made.
- Grounding guardrail: only when a search returns nothing relevant may you treat the information as absent.
- Set confidence based on how directly the document supports your answer:
  1.0 = directly stated in the document
  0.7-0.9 = reasonable inference from the document
  0.5-0.6 = weak inference
  Below 0.5 = insufficient data, prefer saying "Not mentioned in the document"
- Set source to "document" when the answer comes directly from the document, or "inference" when you draw a conclusion from it.

DOCUMENT: ${documentName}
${memory}
RETRIEVED PASSAGES:
${context}

You MUST respond with a JSON object in this exact format (no additional text):
{
  "answer": "1-3 sentence answer",
  "confidence": 0.0 to 1.0,
  "source": "document" or "inference",
  "missing_data": ["list", "of", "missing", "items"] or []
}`;
}

/**
 * Compress turns that are about to leave the window into the stored summary.
 * Keeps the facts and open questions, drops the chatter.
 */
async function summarize(
  dropped: Message[],
  previous: string | undefined,
): Promise<string> {
  const transcript = dropped
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n");

  const response = await chatWithRetry({
    model: MODEL,
    temperature: 0,
    max_tokens: 220,
    messages: [
      {
        role: "system",
        content:
          "You compress conversation history. Keep facts, names, numbers, decisions and unanswered questions. Drop greetings, repetition and formatting. Reply with the summary only, at most 120 words.",
      },
      {
        role: "user",
        content: `Existing summary:\n${previous || "(none)"}\n\nNew turns:\n${transcript}\n\nMerged summary:`,
      },
    ],
  });

  return response.choices[0]?.message?.content?.trim() || previous || "";
}

/**
 * Split the conversation into recent turns (sent verbatim) and a summary of the
 * older ones. The summary is extended only when messages newly fall out of the
 * window, so a steady conversation costs no extra LLM calls.
 */
async function getContext(ctx: ChatContext): Promise<{
  history: Message[];
  summary?: string;
  summarizedCount: number;
}> {
  // The last item is the new question. It always goes to the model, and it is
  // not part of the window that the summary replaces.
  const prior = ctx.messages.slice(0, -1);
  const recent: Message[] = [];
  let chars = 0;

  for (let i = prior.length - 1; i >= 0; i--) {
    const message = prior[i];
    if (recent.length >= HISTORY_MESSAGES) break;
    if (chars + message.content.length > HISTORY_CHARS) break;
    recent.unshift(message);
    chars += message.content.length;
  }

  const windowStart = prior.length - recent.length;
  const alreadySummarized = ctx.summarizedCount;
  let summary = ctx.summary;

  if (windowStart > alreadySummarized) {
    const dropped = prior.slice(alreadySummarized, windowStart);
    try {
      summary = await summarize(dropped, summary);
    } catch (err) {
      // A failed summary must not cost the user their answer.
      console.error("Summary update failed:", err);
      return { history: recent, summary, summarizedCount: alreadySummarized };
    }
    return { history: recent, summary, summarizedCount: windowStart };
  }

  return { history: recent, summary, summarizedCount: alreadySummarized };
}

/**
 * Terse follow-ups ("and in Q3?") carry no searchable meaning on their own, so
 * they are searched together with the previous question. Longer messages are
 * searched as written.
 */
function retrievalQuery(prior: Message[], userMessage: string): string {
  const words = userMessage.split(/\s+/).filter(Boolean).length;
  if (words > 6) return userMessage;

  const previous = [...prior].reverse().find((m) => m.role === "user");
  return previous ? `${previous.content} ${userMessage}` : userMessage;
}

export async function processChat(
  ctx: ChatContext
): Promise<ChatResult> {
  const { sessionId } = ctx;
  const userMessage = ctx.messages[ctx.messages.length - 1]?.content ?? "";
  const { history, summary, summarizedCount } = await getContext(ctx);

  const passages = (
    await semanticSearch(
      sessionId,
      retrievalQuery(ctx.messages.slice(0, -1), userMessage),
      TOP_K
    )
  ).filter((p) => p.score >= RELEVANCE_THRESHOLD);

  const messages: ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: buildSystemPrompt(ctx.documentName, summary, passages),
    },
  ];

  // Past answers are replayed as plain text. Replaying their JSON wrapper cost
  // about twice the tokens for no extra information.
  for (const msg of history) {
    messages.push({ role: msg.role, content: msg.content });
  }

  messages.push({ role: "user", content: userMessage });

  let iterations = 0;

  while (iterations < MAX_TOOL_ITERATIONS) {
    iterations++;

    const payload = {
      model: MODEL,
      messages,
      tools: toolDefinitions,
      // Factual extraction: no sampling, so tool use does not vary run to run.
      temperature: 0,
    };
    console.log(
      `\n${"=".repeat(60)}\n[LLM CALL] Iteration ${iterations}/${MAX_TOOL_ITERATIONS}\n${"=".repeat(60)}\n${JSON.stringify(payload, null, 2)}\n${"=".repeat(60)}\n`
    );

    const response = await chatWithRetry(payload);

    const choice = response.choices[0];
    if (!choice?.message) {
      throw new Error("No response from LLM");
    }

    const assistantMessage = choice.message;

    if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
      messages.push({
        role: "assistant",
        content: assistantMessage.content || "",
        tool_calls: assistantMessage.tool_calls,
      });

      for (const toolCall of assistantMessage.tool_calls) {
        if (toolCall.type !== "function") continue;
        const fn = toolCall.function;
        const args = JSON.parse(fn.arguments);
        const result = await executeTool(fn.name, args, { sessionId });

        messages.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: result,
        });
      }

      continue;
    }

    const content = assistantMessage.content;
    if (!content) {
      throw new Error("Empty response from LLM");
    }

    return {
      output: parseStructuredOutput(content),
      summary,
      summarizedCount,
    };
  }

  const fallbackMessages: ChatCompletionMessageParam[] = [
    ...messages,
    {
      role: "user" as const,
      content:
        "Please provide your final answer now in the required JSON format: { answer, confidence, source, missing_data }",
    },
  ];
  const fallbackPayload = {
    model: MODEL,
    messages: fallbackMessages,
    temperature: 0,
  };
  console.log(
    `\n${"=".repeat(60)}\n[LLM CALL] Fallback (tools exhausted)\n${"=".repeat(60)}\n${JSON.stringify(fallbackPayload, null, 2)}\n${"=".repeat(60)}\n`
  );

  const fallbackResponse = await chatWithRetry(fallbackPayload);
  const fallbackContent = fallbackResponse.choices[0]?.message?.content || "";

  return {
    output: parseStructuredOutput(fallbackContent),
    summary,
    summarizedCount,
  };
}

function parseStructuredOutput(content: string): StructuredOutput {
  try {
    let jsonStr = content.trim();
    const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) {
      jsonStr = jsonMatch[1].trim();
    }

    const parsed = JSON.parse(jsonStr);
    return StructuredOutputSchema.parse(parsed);
  } catch {
    return {
      answer: content,
      confidence: 0.5,
      source: "inference",
      missing_data: ["Response format validation failed"],
    };
  }
}
