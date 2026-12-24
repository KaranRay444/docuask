import type { AppConfig } from "../config";
import { FakeEmbeddingProvider, FakeGenerationProvider } from "./fake";
import { GeminiEmbeddingProvider, GeminiGenerationProvider } from "./gemini";
import type { AiProviders } from "./types";

export type { AiProviders, EmbeddingProvider, GenerationProvider } from "./types";

/**
 * Provider selection is the only place that knows whether AI is live.
 * No key -> deterministic fake providers, so local development, tests and
 * the eval smoke run work without credentials or network access.
 */
export function createProviders(cfg: AppConfig): AiProviders {
  if (cfg.geminiApiKey) {
    return {
      embeddings: new GeminiEmbeddingProvider(
        cfg.geminiApiKey,
        cfg.geminiEmbeddingModel,
        cfg.embeddingDimensions,
      ),
      generation: new GeminiGenerationProvider(cfg.geminiApiKey, cfg.geminiModel),
      live: true,
    };
  }
  return {
    embeddings: new FakeEmbeddingProvider(cfg.embeddingDimensions),
    generation: new FakeGenerationProvider(),
    live: false,
  };
}
