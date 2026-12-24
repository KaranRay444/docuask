import { Router } from "express";
import { z } from "zod";
import type { AppConfig } from "../config";
import { requireAuth } from "../middleware/auth";
import type { AiProviders } from "../providers";
import type { Repositories } from "../repositories";
import { askQuestion } from "../services/ask";
import type { RateLimiter } from "../services/rateLimit";

export function askRouter(
  repos: Repositories,
  providers: AiProviders,
  cfg: AppConfig,
  rateLimiter: RateLimiter,
): Router {
  const router = Router();
  router.use(requireAuth(cfg));

  const askSchema = z.object({
    question: z.string().trim().min(3).max(cfg.maxQuestionChars),
  });

  router.post("/", async (req, res, next) => {
    try {
      const { question } = askSchema.parse(req.body);
      const result = await askQuestion(
        repos,
        providers,
        cfg,
        rateLimiter,
        req.auth!.workspaceId,
        question,
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get("/usage", async (req, res, next) => {
    try {
      const usage = await repos.getUsageToday(req.auth!.workspaceId);
      res.json({ usage });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
