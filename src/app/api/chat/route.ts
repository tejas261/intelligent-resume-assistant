import { NextRequest, NextResponse } from "next/server";
import { processChat } from "@/lib/agent";
import type { Message } from "@/types";

// Tool loop and summary updates can make several LLM calls per request; allow
// more than the default serverless timeout.
export const maxDuration = 60;

/**
 * Cap on the history the client may send. The window used by the agent is much
 * smaller (6 messages), so this only stops a malicious or buggy client from
 * posting megabytes.
 */
const MAX_HISTORY = 100;

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { sessionId, documentName, messages, summary, summarizedCount } =
      body as {
        sessionId?: string;
        documentName?: string;
        messages?: Message[];
        summary?: string;
        summarizedCount?: number;
      };

    if (!sessionId || !documentName || !Array.isArray(messages) || messages.length === 0) {
      return NextResponse.json(
        { error: "sessionId, documentName and messages are required" },
        { status: 400 }
      );
    }

    let history = messages;
    let covered = summarizedCount ?? 0;

    if (history.length > MAX_HISTORY) {
      const dropped = history.length - MAX_HISTORY;
      history = history.slice(dropped);
      // The summary already covers the dropped messages. Counting them again
      // would duplicate facts, so shift the marker with the array.
      covered = Math.max(0, covered - dropped);
    }

    const result = await processChat({
      sessionId,
      documentName,
      messages: history,
      summary,
      summarizedCount: covered,
    });

    return NextResponse.json({
      response: result.output,
      summary: result.summary,
      summarizedCount: result.summarizedCount,
    });
  } catch (error) {
    console.error("Chat error:", error);
    const status = (error as { status?: number }).status;
    if (status === 429) {
      return NextResponse.json(
        { error: "Rate limited by AI provider. Please wait about 30 seconds and try again." },
        { status: 429 }
      );
    }
    return NextResponse.json(
      { error: "Failed to process your question. Please try again." },
      { status: 500 }
    );
  }
}
