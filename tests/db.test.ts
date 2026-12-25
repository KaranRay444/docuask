import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import { ensureSchema, SCHEMA_SQL } from "../src/db";

describe("embedded schema (self-migration on first DB use)", () => {
  it("creates every table and extension idempotently", () => {
    for (const table of ["users", "workspaces", "documents", "chunks", "usage_daily"]) {
      expect(SCHEMA_SQL).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(SCHEMA_SQL).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    expect(SCHEMA_SQL).toContain("CREATE EXTENSION IF NOT EXISTS pgcrypto");
    // No destructive or non-idempotent statements may sneak in: this SQL
    // runs automatically on first database use in production. The one
    // allowed DROP is DROP NOT NULL (Google-only accounts have no
    // password); dropping tables/columns stays forbidden.
    expect(
      SCHEMA_SQL.replace(/ON DELETE CASCADE/gi, "").replace(/DROP NOT NULL/gi, ""),
    ).not.toMatch(/\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i);
    for (const match of SCHEMA_SQL.matchAll(/CREATE (?:TABLE|INDEX|EXTENSION)\s+(?!IF NOT EXISTS)/g)) {
      throw new Error(`Non-idempotent CREATE in SCHEMA_SQL: ${match[0]}`);
    }
  });

  it("stays in sync with migrations/*.sql in filename order", () => {
    const dir = join(__dirname, "..", "migrations");
    const migration = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
    const normalize = (sql: string) =>
      sql
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .replace(/\s+/g, " ")
        .trim();
    expect(normalize(SCHEMA_SQL)).toBe(normalize(migration));
  });

  it("rejects cleanly when no database is configured", async () => {
    await expect(ensureSchema(null)).rejects.toThrow(/DATABASE_URL is not configured/);
  });
});

describe("config defaults", () => {
  it("defaults the embedding model to gemini-embedding-001", () => {
    expect(loadConfig({}).geminiEmbeddingModel).toBe("gemini-embedding-001");
    expect(loadConfig({ GEMINI_EMBEDDING_MODEL: "custom-model" }).geminiEmbeddingModel).toBe(
      "custom-model",
    );
  });
});
