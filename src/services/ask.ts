import type { AppConfig } from "../config";
import { tooManyRequests } from "../errors";
import type { AiProviders } from "../providers";
import type { Repositories } from "../repositories";
import {
  buildGroundedPrompt,
  NOT_COVERED_ANSWER,
  toCitations,
  type Citation,
} from "./prompt";
import type { RateLimiter } from "./rateLimit";

export interface AskResult {
  answer: string;
  citations: Citation[];
  /** True when a model call was made; false for the no-context refusal. */
  generated: boolean;
}

/**
 * Ask pipeline: rate-limit -> embed question -> retrieve top-k chunks from
 * this workspace only -> grounded generation -> citations + usage record.
 *
 * When retrieval finds nothing above the similarity floor, we return the
 * fixed refusal without calling the model: cheaper, faster, and one less
 * chance to hallucinate.
 */
export async function askQuestion(
  repos: Repositories,
  providers: AiProviders,
  cfg: AppConfig,
  rateLimiter: RateLimiter,
  workspaceId: string,
  question: string,
): Promise<AskResult> {
  if (!rateLimiter.allow(workspaceId)) {
    throw tooManyRequests(
      `Rate limit exceeded (${cfg.askRateLimitPerMinute} questions per minute per workspace)`,
    );
  }

  const [questionEmbedding] = await providers.embeddings.embed([question]);
  const retrieved = await repos.searchChunks(workspaceId, questionEmbedding, cfg.askTopK);
  const relevant = retrieved.filter((chunk) => chunk.score >= cfg.askMinSimilarity);

  if (relevant.length === 0) {
    await repos.recordUsage(workspaceId, null, null);
    return { answer: NOT_COVERED_ANSWER, citations: [], generated: false };
  }

  const prompt = buildGroundedPrompt(question, relevant);
  const generation = await providers.generation.generate(prompt);
  await repos.recordUsage(workspaceId, generation.inputTokens, generation.outputTokens);

  // A model refusal carries no citations: the sources did not support an
  // answer, so presenting them as evidence would be misleading.
  const refused = generation.text.trim() === NOT_COVERED_ANSWER;
  return {
    answer: generation.text,
    citations: refused ? [] : toCitations(relevant),
    generated: true,
  };
}
