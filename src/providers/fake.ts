import { createHash } from "node:crypto";
import type { EmbeddingProvider, GenerationProvider, GenerationResult } from "./types";

/**
 * Deterministic fake providers.
 *
 * Used in tests and whenever GEMINI_API_KEY is not configured, so the app
 * boots and the full pipeline (chunk -> embed -> store -> retrieve -> answer)
 * can be exercised without a key or network access.
 *
 * Fake embeddings are a hashed bag-of-words projection: texts that share
 * words land close together under cosine similarity, which is enough for
 * retrieval smoke tests and the eval harness. They are NOT a substitute
 * for real embeddings in production.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly name = "fake";
  constructor(readonly dimensions: number = 768) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.embedOne(text));
  }

  private embedOne(text: string): number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    for (const word of words) {
      const digest = createHash("sha256").update(word).digest();
      const index = digest.readUInt32BE(0) % this.dimensions;
      const sign = digest[4] % 2 === 0 ? 1 : -1;
      vector[index] += sign;
    }
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    if (norm === 0) return vector;
    return vector.map((v) => v / norm);
  }
}

export class FakeGenerationProvider implements GenerationProvider {
  readonly name = "fake";

  async generate(prompt: string): Promise<GenerationResult> {
    // Echo the first context block back as a stand-in answer so citation
    // plumbing can be verified end to end. Clearly labelled as fake output.
    // Anchor on the Context section: the rules above it also mention [1],
    // and matching that would echo prompt instructions as the "answer".
    const contextMatch = prompt.match(/Context:\n\[1\][^\n]*\n([\s\S]*?)(?:\n\n\[2\]|\n\nQuestion:|$)/);
    const snippet = contextMatch?.[1]?.trim().slice(0, 280);
    const text = snippet
      ? `[fake provider] Based on the documents: ${snippet}`
      : "This is not covered in the uploaded documents.";
    return { text, inputTokens: null, outputTokens: null };
  }
}
