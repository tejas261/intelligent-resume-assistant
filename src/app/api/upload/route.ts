import { NextRequest, NextResponse } from "next/server";
import { v4 as uuidv4 } from "uuid";
import { extractTextFromPDF } from "@/lib/pdf-parser";
import { ingestDocument } from "@/lib/rag/ingest";
import { structureDocument } from "@/lib/document-structurer";

// Cold starts download the embedding model (~30 MB) before ingest can run;
// the default serverless timeout is too tight for that.
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    // Embedding runs sequentially, so a huge file cannot finish inside the
    // request budget. 5 MB of text is roughly 300 pages.
    if (file.size > 5 * 1024 * 1024) {
      return NextResponse.json(
        { error: "File is too large. The limit is 5 MB." },
        { status: 413 }
      );
    }

    const isPDF = file.type === "application/pdf";
    const isText =
      file.type.startsWith("text/") || /\.(txt|md|markdown)$/i.test(file.name);

    if (!isPDF && !isText) {
      return NextResponse.json(
        { error: "Only PDF, TXT and Markdown files are supported" },
        { status: 400 }
      );
    }

    let rawText: string;

    if (isPDF) {
      const arrayBuffer = await file.arrayBuffer();
      rawText = await extractTextFromPDF(Buffer.from(arrayBuffer));
    } else {
      rawText = await file.text();
    }

    if (!rawText.trim()) {
      return NextResponse.json(
        { error: "Could not extract text from the file. It may be empty or image-based." },
        { status: 400 }
      );
    }

    // The preview details come from one LLM call. On failure the upload still
    // succeeds and the panel falls back to local highlights.
    const meta = await structureDocument(rawText);
    const document = { name: file.name, text: rawText, meta: meta ?? undefined };

    // No session object: the client owns the conversation and sends it back on
    // every turn. The server only owns the vector index.
    const sessionId = uuidv4();
    const chunks = await ingestDocument(sessionId, rawText);

    return NextResponse.json({ sessionId, document, chunks });
  } catch (error) {
    console.error("Upload error:", error);
    const status = (error as { status?: number }).status;
    if (status === 429) {
      return NextResponse.json(
        { error: "Rate limited by AI provider. Please wait about 30 seconds and try again." },
        { status: 429 }
      );
    }
    return NextResponse.json(
      { error: "Failed to process the document. Please try again." },
      { status: 500 }
    );
  }
}
