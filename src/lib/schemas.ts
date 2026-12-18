import { z } from "zod";

// Models emit numbers for fields like dates or years. Accept them and convert
// to string, so validation matches what the model really returns.
const llmText = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => (v == null ? "" : String(v).trim()));

const llmOptionalText = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((v) => (v == null ? "" : String(v).trim()));

const llmList = z
  .union([z.array(z.union([z.string(), z.number()])), z.null()])
  .nullish()
  .transform((v) =>
    (v ?? []).map((x) => String(x).trim()).filter(Boolean)
  );

export const DocumentMetaSchema = z.object({
  title: llmText,
  subtitle: llmOptionalText.transform((v) => v || undefined),
  summary: llmOptionalText.transform((v) => v || undefined),
  topics: llmList,
  highlights: z
    .union(
      [
        z.array(z.object({ label: llmText, detail: llmText })),
        z.null(),
      ]
    )
    .nullish()
    .transform((v) => (v ?? []).filter((h) => h.label || h.detail)),
  dates: llmList,
  figures: llmList,
});

export const StructuredOutputSchema = z.object({
  answer: z.string(),
  confidence: z.number().min(0).max(1),
  source: z.enum(["document", "inference"]),
  missing_data: z.array(z.string()),
});
