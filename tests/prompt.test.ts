import { describe, expect, it } from "vitest";
import {
  buildGroundedPrompt,
  NOT_COVERED_ANSWER,
  toCitations,
  type RetrievedChunk,
} from "../src/services/prompt";

const chunks: RetrievedChunk[] = [
  {
    documentId: "doc-1",
    documentName: "refund-policy.pdf",
    chunkIndex: 0,
    pageNumber: 2,
    content: "Refunds are processed within 5 to 7 business days.",
    score: 0.81234,
  },
  {
    documentId: "doc-2",
    documentName: "menu.pdf",
    chunkIndex: 3,
    pageNumber: null,
    content: "Butter chicken costs 340 rupees.",
    score: 0.5,
  },
];

describe("buildGroundedPrompt", () => {
  it("instructs the model to answer only from context with a fixed refusal", () => {
    const prompt = buildGroundedPrompt("How long do refunds take?", chunks);
    expect(prompt).toContain("Answer ONLY using the context below");
    expect(prompt).toContain(`reply exactly: "${NOT_COVERED_ANSWER}"`);
    expect(prompt).toContain("Question: How long do refunds take?");
  });

  it("numbers context blocks and labels document and page", () => {
    const prompt = buildGroundedPrompt("q", chunks);
    expect(prompt).toContain("[1] (document: refund-policy.pdf, page 2)");
    expect(prompt).toContain("[2] (document: menu.pdf)");
    expect(prompt).toContain("Refunds are processed within 5 to 7 business days.");
  });
});

describe("toCitations", () => {
  it("maps chunks to 1-based citations with rounded scores", () => {
    const citations = toCitations(chunks);
    expect(citations[0]).toMatchObject({
      ref: 1,
      documentName: "refund-policy.pdf",
      pageNumber: 2,
      score: 0.812,
    });
    expect(citations[1].ref).toBe(2);
    expect(citations[1].pageNumber).toBeNull();
  });

  it("truncates long snippets", () => {
    const long: RetrievedChunk = { ...chunks[0], content: "y".repeat(500) };
    const [citation] = toCitations([long], 100);
    expect(citation.snippet.length).toBeLessThanOrEqual(103);
    expect(citation.snippet.endsWith("...")).toBe(true);
  });
});
