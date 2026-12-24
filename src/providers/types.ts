export interface EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface GenerationResult {
  text: string;
  /** Provider-reported token usage when available; null otherwise. */
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface GenerationProvider {
  readonly name: string;
  generate(prompt: string): Promise<GenerationResult>;
}

export interface AiProviders {
  embeddings: EmbeddingProvider;
  generation: GenerationProvider;
  /** True when real AI calls will be made; false for the fake provider. */
  live: boolean;
}
