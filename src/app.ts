import path from "node:path";
import cors from "cors";
import express, { type Express } from "express";
import { config as defaultConfig, type AppConfig } from "./config";
import { pingDatabase } from "./db";
import { errorHandler } from "./errors";
import { createProviders, type AiProviders } from "./providers";
import { InMemoryRepositories, PgRepositories, type Repositories } from "./repositories";
import { askRouter } from "./routes/ask";
import { authRouter } from "./routes/auth";
import { documentsRouter } from "./routes/documents";
import { googleAuthRouter } from "./routes/googleAuth";
import { isGoogleConfigured, type FetchFn } from "./services/googleAuth";
import { RateLimiter } from "./services/rateLimit";

export interface AppDeps {
  cfg?: AppConfig;
  repos?: Repositories;
  providers?: AiProviders;
  /** Injectable fetch for Google's token/JWKS endpoints (tests mock it). */
  googleFetch?: FetchFn;
}

/**
 * App factory with injectable dependencies: production wires Postgres +
 * env-selected AI providers; tests wire in-memory repos + fake providers,
 * so the full HTTP surface is testable without a database or API key.
 * DOCUASK_DEMO_MODE=1 (with no DATABASE_URL) also selects the in-memory
 * repositories so the web UI can be demoed end to end locally.
 */
export function createApp(deps: AppDeps = {}): Express {
  const cfg = deps.cfg ?? defaultConfig;
  const demoMode = cfg.demoMode && !cfg.databaseUrl;
  const repos = deps.repos ?? (demoMode ? new InMemoryRepositories() : new PgRepositories());
  const providers = deps.providers ?? createProviders(cfg);
  const rateLimiter = new RateLimiter(cfg.askRateLimitPerMinute);

  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    next();
  });
  app.use(cors());
  app.use(express.json({ limit: "1mb" }));

  app.get("/health", async (_req, res) => {
    // Real check, not just env presence: pingDatabase also ensures the
    // idempotent schema, so a green health means tables exist and answer.
    let database: string;
    let status = "ok";
    if (cfg.databaseUrl) {
      try {
        await pingDatabase(cfg.databaseUrl);
        database = "connected";
      } catch {
        database = "configured (unreachable)";
        status = "degraded";
      }
    } else {
      database = demoMode ? "in-memory (demo mode)" : "not configured";
    }
    res.json({
      status,
      database,
      googleAuth: isGoogleConfigured(cfg) ? "configured" : "not configured",
      ai: providers.live ? "live" : "fake provider (no GEMINI_API_KEY)",
      generationModel: cfg.geminiModel,
      embeddingModel: cfg.geminiEmbeddingModel,
      limits: {
        maxUploadMb: Math.round(cfg.maxUploadBytes / (1024 * 1024)),
        maxPdfPages: cfg.maxPdfPages,
        maxDocumentsPerWorkspace: cfg.maxDocumentsPerWorkspace,
        maxQuestionChars: cfg.maxQuestionChars,
        askRateLimitPerMinute: cfg.askRateLimitPerMinute,
      },
    });
  });

  app.use("/api/auth", authRouter(repos, cfg));
  // Browser OAuth flow: /auth/google and /auth/google/callback (the
  // redirect URI registered with Google). Mounted before static/SPA
  // fallback so it is never swallowed by the web UI shell.
  app.use("/auth", googleAuthRouter(repos, cfg, deps.googleFetch));
  app.use("/api/documents", documentsRouter(repos, providers, cfg));
  app.use("/api/ask", askRouter(repos, providers, cfg, rateLimiter));

  // Web UI: static files from public/ (works from both src/ via tsx and
  // dist/ after build, since both sit one level below the project root).
  const publicDir = path.join(__dirname, "..", "public");
  app.use(express.static(publicDir, { index: "index.html", maxAge: "1h" }));

  app.use((req, res, next) => {
    // SPA fallback for browser routes; API misses stay JSON 404s.
    if (
      req.method === "GET" &&
      !req.path.startsWith("/api/") &&
      !req.path.startsWith("/auth/") &&
      req.path !== "/health"
    ) {
      res.sendFile(path.join(publicDir, "index.html"));
      return;
    }
    next();
  });
  app.use((_req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "Route not found" } });
  });
  app.use(errorHandler);
  return app;
}
