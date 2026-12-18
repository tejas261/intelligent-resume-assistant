import { chunkText } from "./chunker";
import { buildIndex } from "./vector-store";

/**
 * Ingest a document into the RAG index for a session:
 * text -> chunks -> embeddings -> vector store.
 *
 * @returns number of chunks indexed
 */
export async function ingestDocument(
  sessionId: string,
  text: string,
): Promise<number> {
  const chunks = chunkText(text);
  const count = await buildIndex(sessionId, chunks);
  console.log(`[RAG] Ingested ${count} chunks for document ${sessionId}`);
  return count;
}
