import { NextRequest, NextResponse } from "next/server";
import { ingestDocument } from "@/lib/rag/ingest";
import { hasIndex } from "@/lib/rag/vector-store";
import { structureDocument } from "@/lib/document-structurer";
import type { DocumentData } from "@/types";

// Restore re-embeds the document; cold starts also download the embedding model.
export const maxDuration = 60;

/**
 * Rebuild the vector index for a session that the client restored from its own
 * storage. The server keeps no session state, so this is the only work needed.
 * Sessions saved before the preview metadata existed also get it here.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { sessionId, document } = body as {
      sessionId: string;
      document: DocumentData;
    };

    if (!sessionId || !document?.text) {
      return NextResponse.json(
        { error: "sessionId and document are required" },
        { status: 400 }
      );
    }

    let reindexed = false;
    if (!(await hasIndex(sessionId))) {
      await ingestDocument(sessionId, document.text);
      reindexed = true;
    }

    const meta = document.meta ?? (await structureDocument(document.text)) ?? undefined;

    return NextResponse.json({ ok: true, reindexed, meta });
  } catch (error) {
    console.error("Restore error:", error);
    return NextResponse.json(
      { error: "Failed to restore session" },
      { status: 500 }
    );
  }
}
