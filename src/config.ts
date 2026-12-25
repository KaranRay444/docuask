export interface AppConfig {
  port: number;
  databaseUrl: string | null;
  jwtSecret: string;
  jwtExpiresIn: string;
  geminiApiKey: string | null;
  geminiEmbeddingModel: string;
  /** Generation model for the Interactions API (GEMINI_MODEL env). */
  geminiModel: string;
  embeddingDimensions: number;
  chunkSizeChars: number;
  chunkOverlapChars: number;
  askTopK: number;
  askMinSimilarity: number;
  askRateLimitPerMinute: number;
  maxQuestionChars: number;
  maxUploadBytes: number;
  maxPdfPages: number;
  maxDocumentsPerWorkspace: number;
  /**
   * DOCUASK_DEMO_MODE=1: run with in-memory repositories when no
   * DATABASE_URL is set, so the UI can be demoed end to end without a
   * database. Data is lost on restart; never enable in production.
   */
  demoMode: boolean;
  /**
   * Google OAuth ("Continue with Google"). All three come from the
   * deployment environment; when the client id/secret are absent the
   * Google button is hidden and email/password auth works as before.
   */
  googleClientId: string | null;
  googleClientSecret: string | null;
  /**
   * Exact OAuth redirect URI registered in Google Cloud Console, e.g.
   * https://docuask.karanrajbhar.in/auth/google/callback. When unset it
   * is derived from APP_BASE_URL, else from the incoming request origin.
   */
  googleRedirectUri: string | null;
  /** Public base URL of this deployment (APP_BASE_URL), no trailing slash. */
  appBaseUrl: string | null;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function floatFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const chunkSizeChars = intFromEnv(env, "CHUNK_SIZE_CHARS", 1200);
  const chunkOverlapChars = Math.min(
    intFromEnv(env, "CHUNK_OVERLAP_CHARS", 200),
    Math.max(0, chunkSizeChars - 1),
  );
  return {
    port: intFromEnv(env, "PORT", 4000),
    databaseUrl: env.DATABASE_URL?.trim() || null,
    jwtSecret: env.JWT_SECRET?.trim() || "dev-only-secret-change-me",
    jwtExpiresIn: env.JWT_EXPIRES_IN?.trim() || "7d",
    geminiApiKey: env.GEMINI_API_KEY?.trim() || null,
    geminiEmbeddingModel: env.GEMINI_EMBEDDING_MODEL?.trim() || "gemini-embedding-001",
    geminiModel:
      env.GEMINI_MODEL?.trim() || env.GEMINI_GENERATION_MODEL?.trim() || "gemini-3-flash-preview",
    embeddingDimensions: intFromEnv(env, "EMBEDDING_DIMENSIONS", 768),
    chunkSizeChars,
    chunkOverlapChars,
    askTopK: intFromEnv(env, "ASK_TOP_K", 5),
    askMinSimilarity: floatFromEnv(env, "ASK_MIN_SIMILARITY", 0.05),
    askRateLimitPerMinute: intFromEnv(env, "ASK_RATE_LIMIT_PER_MINUTE", 20),
    maxQuestionChars: intFromEnv(env, "MAX_QUESTION_CHARS", 500),
    maxUploadBytes: intFromEnv(env, "MAX_UPLOAD_MB", 10) * 1024 * 1024,
    maxPdfPages: intFromEnv(env, "MAX_PDF_PAGES", 100),
    maxDocumentsPerWorkspace: intFromEnv(env, "MAX_DOCUMENTS_PER_WORKSPACE", 50),
    demoMode: ["1", "true", "yes"].includes((env.DOCUASK_DEMO_MODE ?? "").trim().toLowerCase()),
    googleClientId: env.GOOGLE_CLIENT_ID?.trim() || null,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET?.trim() || null,
    googleRedirectUri: env.GOOGLE_REDIRECT_URI?.trim() || null,
    appBaseUrl: (env.APP_BASE_URL?.trim() || env.PUBLIC_BASE_URL?.trim() || "").replace(/\/+$/, "") || null,
  };
}

export const config: AppConfig = loadConfig();
