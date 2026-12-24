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
      const workspaceId = req.auth!.workspaceId;
      const [usage, documents] = await Promise.all([
        repos.getUsageToday(workspaceId),
        repos.listDocuments(workspaceId),
      ]);
      res.json({
        usage,
        limits: {
          askRateLimitPerMinute: cfg.askRateLimitPerMinute,
          maxQuestionChars: cfg.maxQuestionChars,
          maxUploadBytes: cfg.maxUploadBytes,
          maxUploadMb: Math.round(cfg.maxUploadBytes / (1024 * 1024)),
          maxPdfPages: cfg.maxPdfPages,
          maxDocumentsPerWorkspace: cfg.maxDocumentsPerWorkspace,
        },
        documents: {
          total: documents.length,
          ready: documents.filter((d) => d.status === "ready").length,
          processing: documents.filter((d) => d.status === "processing" || d.status === "uploaded").length,
          failed: documents.filter((d) => d.status === "failed").length,
          pages: documents.reduce((sum, d) => sum + (d.pageCount ?? 0), 0),
          sections: documents.reduce((sum, d) => sum + d.chunkCount, 0),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
