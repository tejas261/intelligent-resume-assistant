import { Pool } from "pg";
import { embed, embedBatch } from "./embeddings";

export interface RetrievedChunk {
  text: string;
  /** Cosine similarity in [-1, 1]; higher = more relevant. */
  score: number;
}

// Dimension of Xenova/all-MiniLM-L6-v2. Changing embedding model means changing
// this and the `embedding vector(384)` column together.
const EMBEDDING_DIM = 384;

// Next.js dev recompiles re-run this module, so a module-level pool would leak
// a connection pool per reload. Cache it on globalThis outside production.
const globalForPg = globalThis as unknown as { pgPool?: Pool };

function getPool(): Pool {
  if (!globalForPg.pgPool) {
    // ssl mode comes from the URL (`?sslmode=require` for Neon, nothing for
    // local docker), so no connection options need branching here.
    globalForPg.pgPool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return globalForPg.pgPool;
}

// Schema is created on first use so a fresh database (or a new Neon branch)
// needs no manual migration step.
let schemaPromise: Promise<void> | null = null;

function ensureSchema(): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const pool = getPool();
      await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS document_chunks (
          session_id  text    NOT NULL,
          chunk_index integer NOT NULL,
          content     text    NOT NULL,
          embedding   vector(${EMBEDDING_DIM}) NOT NULL,
          PRIMARY KEY (session_id, chunk_index)
        )
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS document_chunks_embedding_idx
        ON document_chunks USING hnsw (embedding vector_cosine_ops)
      `);
    })().catch((err) => {
      // Don't cache a failed setup; let the next request retry.
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

/**
 * Embed the given chunks and (re)build this session's rows. Replaces any
 * existing chunks for that session.
 *
 * @returns number of chunks indexed
 */
export async function buildIndex(
  sessionId: string,
  chunks: string[],
): Promise<number> {
  await ensureSchema();
  const embeddings = await embedBatch(chunks);

  // Delete + insert in one transaction so a failed rebuild can't leave a
  // session with half its chunks, and a shorter new document can't leave stale
  // higher-index rows behind.
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM document_chunks WHERE session_id = $1", [
      sessionId,
    ]);
    for (let i = 0; i < chunks.length; i++) {
      await client.query(
        `INSERT INTO document_chunks (session_id, chunk_index, content, embedding)
         VALUES ($1, $2, $3, $4::vector)`,
        [sessionId, i, chunks[i], JSON.stringify(embeddings[i])],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return chunks.length;
}

/**
 * Embed the query and return the top-k most similar chunks for a session.
 * Returns [] if the session has no chunks indexed.
 */
export async function semanticSearch(
  sessionId: string,
  query: string,
  k = 4,
): Promise<RetrievedChunk[]> {
  await ensureSchema();
  const queryEmbedding = await embed(query);

  // `<=>` is cosine distance; convert to similarity to keep the [-1, 1]
  // "higher = better" contract the rest of the app relies on.
  const result = await getPool().query<{ content: string; score: number }>(
    `SELECT content,
            1 - (embedding <=> $2::vector) AS score
     FROM document_chunks
     WHERE session_id = $1
     ORDER BY embedding <=> $2::vector
     LIMIT $3`,
    [sessionId, JSON.stringify(queryEmbedding), k],
  );

  return result.rows.map((row) => ({
    text: row.content,
    score: Number(row.score),
  }));
}

/**
 * Exact substring lookup. Embeddings miss literal tokens (codes, names, clause
 * numbers), so this backs them up. Returns plain text, not scores.
 */
export async function keywordSearch(
  sessionId: string,
  term: string,
  k = 4,
): Promise<string[]> {
  await ensureSchema();
  const result = await getPool().query<{ content: string }>(
    `SELECT content
     FROM document_chunks
     WHERE session_id = $1 AND content ILIKE $2
     ORDER BY chunk_index
     LIMIT $3`,
    [sessionId, `%${term}%`, k],
  );
  return result.rows.map((row) => row.content);
}

export async function hasIndex(sessionId: string): Promise<boolean> {
  await ensureSchema();
  const result = await getPool().query(
    "SELECT EXISTS (SELECT 1 FROM document_chunks WHERE session_id = $1) AS present",
    [sessionId],
  );
  return result.rows[0].present as boolean;
}

export async function clearIndex(sessionId: string): Promise<void> {
  await ensureSchema();
  await getPool().query("DELETE FROM document_chunks WHERE session_id = $1", [
    sessionId,
  ]);
}
