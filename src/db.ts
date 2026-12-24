import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "./config";
import { serviceUnavailable } from "./errors";

let pool: Pool | null = null;

/**
 * Lazy pool: the app must boot (and /health must answer) even when
 * DATABASE_URL is not configured yet. Routes that need the database
 * fail with a clear 503 instead of crashing the process.
 */
export function getPool(): Pool {
  if (!config.databaseUrl) {
    throw serviceUnavailable("DATABASE_URL is not configured");
  }
  if (!pool) {
    pool = new Pool({
      connectionString: config.databaseUrl,
      ssl: config.databaseUrl.includes("sslmode=require")
        ? { rejectUnauthorized: false }
        : undefined,
      max: 10,
    });
  }
  return pool;
}

export function isDatabaseConfigured(): boolean {
  return config.databaseUrl !== null;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await getPool().query<T>(text, params as never[]);
  return result.rows;
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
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
