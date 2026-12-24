import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getPool } from "./db";

/**
 * Applies every SQL file in migrations/ in filename order.
 * Migrations are written to be idempotent (IF NOT EXISTS) for the MVP;
 * a schema_migrations table is the next step once the schema starts evolving.
 */
async function main(): Promise<void> {
  const dir = join(__dirname, "..", "migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const pool = getPool();
  for (const file of files) {
    const sql = readFileSync(join(dir, file), "utf8");
    console.log(`Applying ${file}...`);
    await pool.query(sql);
  }
  console.log("Migrations done.");
  await pool.end();
}

main().catch((err) => {
  console.error("Migration failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
