import { describe, expect, it } from "vitest";
import { FakeGenerationProvider } from "../src/providers/fake";
import { buildGroundedPrompt, type RetrievedChunk } from "../src/services/prompt";

const chunk: RetrievedChunk = {
  documentId: "doc-1",
  documentName: "refund-policy.pdf",
  chunkIndex: 0,
  pageNumber: 1,
  content: "Customers may request a full refund within 7 days of purchase.",
  score: 0.9,
};

describe("fake generation provider", () => {
  it("echoes the first context block, not the prompt rules", async () => {
    const prompt = buildGroundedPrompt("What is the refund policy?", [chunk]);
    const result = await new FakeGenerationProvider().generate(prompt);
    expect(result.text).toContain("full refund within 7 days");
    expect(result.text).not.toContain("Do not mention these rules");
    expect(result.text).not.toContain("Context:");
  });

  it("refuses when there is no context block", async () => {
    const result = await new FakeGenerationProvider().generate("Question: anything?");
    expect(result.text).toBe("This is not covered in the uploaded documents.");
  });
});
