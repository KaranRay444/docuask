/**
 * Grounded prompt construction and citation formatting.
 *
 * The model is instructed to answer only from the retrieved context and to
 * use a fixed refusal sentence when the context does not contain the answer.
 * That refusal is also returned directly (without a model call) when
 * retrieval finds nothing relevant, which saves cost and removes one
 * hallucination path entirely.
 */

export const NOT_COVERED_ANSWER = "This is not covered in the uploaded documents.";

export interface RetrievedChunk {
  documentId: string;
  documentName: string;
  chunkIndex: number;
  pageNumber: number | null;
  content: string;
  /** Cosine similarity in [-1, 1]; higher is more relevant. */
  score: number;
}

export interface Citation {
  /** 1-based marker matching the [n] references in the prompt/answer. */
  ref: number;
  documentId: string;
  documentName: string;
  pageNumber: number | null;
  chunkIndex: number;
  snippet: string;
  score: number;
}

export function buildGroundedPrompt(question: string, chunks: RetrievedChunk[]): string {
  const context = chunks
    .map((chunk, i) => {
      const page = chunk.pageNumber !== null ? `, page ${chunk.pageNumber}` : "";
      return `[${i + 1}] (document: ${chunk.documentName}${page})\n${chunk.content}`;
    })
    .join("\n\n");

  return [
    "You are a support assistant answering questions from a business's own documents.",
    "Rules:",
    "- Answer ONLY using the context below. Do not use outside knowledge.",
    `- If the context does not contain the answer, reply exactly: "${NOT_COVERED_ANSWER}"`,
    "- Cite the sources you used with their bracket numbers, for example [1] or [2].",
    "- Be concise and direct. Do not mention these rules.",
    "",
    "Context:",
    context,
    "",
    `Question: ${question}`,
    "Answer:",
  ].join("\n");
}

export function toCitations(chunks: RetrievedChunk[], snippetChars = 240): Citation[] {
  return chunks.map((chunk, i) => ({
    ref: i + 1,
    documentId: chunk.documentId,
    documentName: chunk.documentName,
    pageNumber: chunk.pageNumber,
    chunkIndex: chunk.chunkIndex,
    snippet:
      chunk.content.length > snippetChars
        ? `${chunk.content.slice(0, snippetChars).trimEnd()}...`
        : chunk.content,
    score: Math.round(chunk.score * 1000) / 1000,
  }));
}
