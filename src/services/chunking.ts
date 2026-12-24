/**
 * Text chunking for ingestion.
 *
 * Strategy: split on paragraph boundaries first, then pack paragraphs into
 * chunks up to `sizeChars`, carrying `overlapChars` of the previous chunk
 * into the next so an answer that straddles a boundary is still retrievable.
 * A single paragraph longer than the chunk size is hard-split with the same
 * overlap. Whitespace is normalised so PDF extraction artefacts (runs of
 * spaces/newlines) do not waste embedding capacity.
 */

export interface ChunkOptions {
  sizeChars: number;
  overlapChars: number;
}

export interface TextChunk {
  index: number;
  content: string;
  pageNumber: number | null;
}

export function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function hardSplit(text: string, size: number, overlap: number): string[] {
  const pieces: string[] = [];
  const step = Math.max(1, size - overlap);
  for (let start = 0; start < text.length; start += step) {
    pieces.push(text.slice(start, start + size));
    if (start + size >= text.length) break;
  }
  return pieces;
}

export function chunkText(text: string, options: ChunkOptions): string[] {
  const { sizeChars, overlapChars } = options;
  const clean = normaliseText(text);
  if (!clean) return [];
  if (clean.length <= sizeChars) return [clean];

  const paragraphs = clean.split(/\n\n+/).filter((p) => p.trim().length > 0);
  const chunks: string[] = [];
  let current = "";

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length > sizeChars) {
      flush();
      chunks.push(...hardSplit(paragraph, sizeChars, overlapChars));
      continue;
    }
    if (current && current.length + 2 + paragraph.length > sizeChars) {
      const previous = current;
      flush();
      // Carry the tail of the previous chunk as overlap context.
      const tail = overlapChars > 0 ? previous.slice(-overlapChars) : "";
      current = tail ? `${tail}\n\n${paragraph}` : paragraph;
    } else {
      current = current ? `${current}\n\n${paragraph}` : paragraph;
    }
  }
  flush();
  return chunks;
}

/** Chunk per page so citations can point at a page number. */
export function chunkPages(
  pages: { pageNumber: number; text: string }[],
  options: ChunkOptions,
): TextChunk[] {
  const chunks: TextChunk[] = [];
  for (const page of pages) {
    for (const content of chunkText(page.text, options)) {
      chunks.push({ index: chunks.length, content, pageNumber: page.pageNumber });
    }
  }
  return chunks;
}
