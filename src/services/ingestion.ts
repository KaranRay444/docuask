import pdfParse from "pdf-parse";
import type { AppConfig } from "../config";
import { badRequest } from "../errors";
import type { AiProviders } from "../providers";
import type { DocumentRecord, Repositories } from "../repositories";
import { chunkPages } from "./chunking";

export interface ExtractedPage {
  pageNumber: number;
  text: string;
}

/**
 * Extract text page by page so chunks (and therefore citations) can point
 * at a page number. pdf-parse exposes this through its pagerender hook.
 */
export async function extractPdfPages(buffer: Buffer): Promise<ExtractedPage[]> {
  const pages: ExtractedPage[] = [];
  let pageNumber = 0;
  // pdf-parse/pdf.js reads the underlying ArrayBuffer and ignores
  // Buffer.byteOffset, which corrupts parsing for pooled buffers
  // (multer memory storage included). Hand it an exact-size copy.
  const data = new Uint8Array(buffer.length);
  data.set(buffer);
  try {
    await pdfParse(data as unknown as Buffer, {
      pagerender: async (pageData: {
        getTextContent: () => Promise<{ items: { str: string; transform: number[] }[] }>;
      }) => {
        pageNumber += 1;
        const currentPage = pageNumber;
        const textContent = await pageData.getTextContent();
        let lastY: number | null = null;
        let text = "";
        for (const item of textContent.items) {
          const y = item.transform[5];
          if (lastY !== null && Math.abs(y - lastY) > 2) text += "\n";
          text += `${item.str} `;
          lastY = y;
        }
        pages.push({ pageNumber: currentPage, text: text.trim() });
        return text;
      },
    });
  } catch {
    throw badRequest("Could not read this PDF. It may be corrupt or password-protected.");
  }
  return pages.filter((page) => page.text.length > 0);
}

/**
 * Ingestion pipeline: extract -> chunk -> embed -> store.
 * Runs inline in the upload request for the MVP (embedding is one batched
 * API call, so this is seconds, not minutes). The status transitions are
 * recorded either way, so moving this to a background queue later does not
 * change the API.
 */
export async function ingestDocument(
  repos: Repositories,
  providers: AiProviders,
  cfg: AppConfig,
  workspaceId: string,
  document: DocumentRecord,
  pages: ExtractedPage[],
): Promise<DocumentRecord> {
  await repos.updateDocumentStatus(workspaceId, document.id, "processing");
  try {
    if (pages.length === 0) {
      throw badRequest("No readable text found in this PDF (scanned images need OCR, not supported yet).");
    }
    const chunks = chunkPages(pages, {
      sizeChars: cfg.chunkSizeChars,
      overlapChars: cfg.chunkOverlapChars,
    });
    if (chunks.length === 0) {
      throw badRequest("No readable text found in this PDF.");
    }
    const embeddings = await providers.embeddings.embed(chunks.map((c) => c.content));
    await repos.replaceChunks(
      workspaceId,
      document.id,
      chunks.map((chunk, i) => ({
        chunkIndex: chunk.index,
        pageNumber: chunk.pageNumber,
        content: chunk.content,
        embedding: embeddings[i],
      })),
    );
    await repos.updateDocumentStatus(workspaceId, document.id, "ready", {
      pageCount: pages.length,
      chunkCount: chunks.length,
      error: null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Ingestion failed";
    await repos.updateDocumentStatus(workspaceId, document.id, "failed", { error: message });
    throw err;
  }
  const updated = await repos.getDocument(workspaceId, document.id);
  return updated ?? document;
}
