export interface DocumentHighlight {
  label: string;
  detail: string;
}

/** Structured preview extracted from the document at upload. */
export interface DocumentMeta {
  title: string;
  subtitle?: string;
  summary?: string;
  topics: string[];
  highlights: DocumentHighlight[];
  dates: string[];
  figures: string[];
}

export interface DocumentData {
  /** Original filename. */
  name: string;
  /** Extracted plain text. Kept client-side so a restored session can re-index. */
  text: string;
  /** Missing when extraction failed or for sessions from an older version. */
  meta?: DocumentMeta;
}

export interface StructuredOutput {
  answer: string;
  confidence: number;
  source: "document" | "inference";
  missing_data: string[];
}

export interface Message {
  role: "user" | "assistant";
  content: string;
  structured?: StructuredOutput;
  timestamp: number;
}

export interface Session {
  id: string;
  document: DocumentData;
  messages: Message[];
  /** Chunks indexed for this document. Display only. */
  chunks?: number;
  /** Summary of the messages that already fell out of the context window. */
  summary?: string;
  /** How many leading messages `summary` replaces. */
  summarizedCount?: number;
  created_at: number;
}
