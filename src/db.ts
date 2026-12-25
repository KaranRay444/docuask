import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "./config";
import { serviceUnavailable } from "./errors";

/**
 * Idempotent schema, identical to migrations/*.sql applied in filename
 * order (keep them in sync; tests/db.test.ts enforces it). It is embedded
 * because the serverless bundle does not include the
 * migrations/ directory, and managed Postgres URLs (e.g. Neon via the
 * Vercel integration) are sensitive env vars whose values cannot be read
 * back to run `npm run migrate` from outside. So the app ensures its own
 * schema on first database use; every statement is IF NOT EXISTS, making
 * repeat runs and concurrent cold starts safe no-ops.
 */
export const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One workspace per user for the MVP. Documents and usage hang off the
-- workspace, not the user, so team workspaces can be added later without
-- moving document ownership.
CREATE TABLE IF NOT EXISTS workspaces (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_id);

CREATE TABLE IF NOT EXISTS documents (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'uploaded'
               CHECK (status IN ('uploaded', 'processing', 'ready', 'failed')),
  page_count   INTEGER,
  chunk_count  INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  size_bytes   BIGINT,
  source       TEXT NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'sample')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE documents ADD COLUMN IF NOT EXISTS size_bytes BIGINT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'upload';

CREATE INDEX IF NOT EXISTS idx_documents_workspace ON documents(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chunks (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  document_id  UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index  INTEGER NOT NULL,
  page_number  INTEGER,
  content      TEXT NOT NULL,
  embedding    vector(768) NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_chunks_workspace ON chunks(workspace_id);
CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id);
-- Approximate nearest-neighbour index for cosine distance (<=>).
-- ivfflat needs some rows before it is useful; exact search is used
-- automatically while the table is small.
CREATE INDEX IF NOT EXISTS idx_chunks_embedding
  ON chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

-- Per-workspace daily usage, for cost visibility and future quotas.
CREATE TABLE IF NOT EXISTS usage_daily (
  workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day           DATE NOT NULL,
  ask_calls     INTEGER NOT NULL DEFAULT 0,
  input_tokens  BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, day)
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub);
`;

const pools = new Map<string, Pool>();
const schemaReady = new Map<string, Promise<void>>();

/**
 * Lazy pool: the app must boot (and /health must answer) even when
 * DATABASE_URL is not configured yet. Routes that need the database
 * fail with a clear 503 instead of crashing the process.
 */
export function getPool(databaseUrl: string | null = config.databaseUrl): Pool {
  if (!databaseUrl) {
    throw serviceUnavailable("DATABASE_URL is not configured");
  }
  let pool = pools.get(databaseUrl);
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: databaseUrl.includes("sslmode=require")
        ? { rejectUnauthorized: false }
        : undefined,
      max: 10,
      connectionTimeoutMillis: 10_000,
    });
    pools.set(databaseUrl, pool);
  }
  return pool;
}

export function isDatabaseConfigured(): boolean {
  return config.databaseUrl !== null;
}

/**
 * Apply the idempotent schema once per process (memoized promise, so
 * concurrent first requests share one run). A failure clears the memo so
 * the next request retries instead of caching the error forever.
 */
export function ensureSchema(databaseUrl: string | null = config.databaseUrl): Promise<void> {
  if (!databaseUrl) {
    return Promise.reject(serviceUnavailable("DATABASE_URL is not configured"));
  }
  let pending = schemaReady.get(databaseUrl);
  if (!pending) {
    pending = getPool(databaseUrl)
      .query(SCHEMA_SQL)
      .then(() => undefined)
      .catch((err) => {
        schemaReady.delete(databaseUrl);
        throw err;
      });
    schemaReady.set(databaseUrl, pending);
  }
  return pending;
}

/** Real connectivity check for /health: schema ensured + SELECT 1. */
export async function pingDatabase(databaseUrl: string | null = config.databaseUrl): Promise<void> {
  await ensureSchema(databaseUrl);
  await getPool(databaseUrl).query("SELECT 1");
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  await ensureSchema();
  const result = await getPool().query<T>(text, params as never[]);
  return result.rows;
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** pgvector literal format: '[0.1,0.2,...]' */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}
