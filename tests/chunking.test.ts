import { describe, expect, it } from "vitest";
import { chunkPages, chunkText, normaliseText } from "../src/services/chunking";

describe("normaliseText", () => {
  it("collapses whitespace and blank-line runs", () => {
    expect(normaliseText("a  b\r\n\r\n\r\nc\t d")).toBe("a b\n\nc d");
  });
});

describe("chunkText", () => {
  it("returns a single chunk for short text", () => {
    expect(chunkText("hello world", { sizeChars: 100, overlapChars: 10 })).toEqual([
      "hello world",
    ]);
  });

  it("returns no chunks for empty text", () => {
    expect(chunkText("   \n\n  ", { sizeChars: 100, overlapChars: 10 })).toEqual([]);
  });

  it("packs paragraphs up to the size limit", () => {
    const text = ["a".repeat(60), "b".repeat(60), "c".repeat(60)].join("\n\n");
    const chunks = chunkText(text, { sizeChars: 130, overlapChars: 0 });
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toContain("a".repeat(60));
    expect(chunks[0]).toContain("b".repeat(60));
    expect(chunks[1]).toContain("c".repeat(60));
  });

  it("carries overlap from the previous chunk", () => {
    const text = ["a".repeat(80), "b".repeat(80)].join("\n\n");
    const chunks = chunkText(text, { sizeChars: 100, overlapChars: 20 });
    expect(chunks.length).toBe(2);
    expect(chunks[1].startsWith("a".repeat(20))).toBe(true);
    expect(chunks[1]).toContain("b".repeat(80));
  });

  it("hard-splits a single oversized paragraph with overlap", () => {
    const text = "x".repeat(250);
    const chunks = chunkText(text, { sizeChars: 100, overlapChars: 20 });
    expect(chunks.length).toBe(3);
    expect(chunks[0].length).toBe(100);
    // step = 80, so chunk 2 starts at offset 80 and overlaps by 20 chars
    expect(chunks[2].length).toBe(90);
  });
});

describe("chunkPages", () => {
  it("keeps page numbers and a global chunk index", () => {
    const chunks = chunkPages(
      [
        { pageNumber: 1, text: "first page text" },
        { pageNumber: 2, text: "second page text" },
      ],
      { sizeChars: 100, overlapChars: 10 },
    );
    expect(chunks).toEqual([
      { index: 0, content: "first page text", pageNumber: 1 },
      { index: 1, content: "second page text", pageNumber: 2 },
    ]);
  });
});
