import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { loadConfig } from "../config.js";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");
export const migrationFiles = () => fs.readdirSync(dir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();

/** Idempotent. A transaction-scoped advisory lock serialises concurrent migrators (api + indexer boot). */
export async function migrate(databaseUrl: string): Promise<string[]> {
  const c = new pg.Client({ connectionString: databaseUrl });
  await c.connect();
  const applied: string[] = [];
  try {
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    for (const f of migrationFiles()) {
      await c.query("BEGIN");
      try {
        await c.query("SELECT pg_advisory_xact_lock(7100001)");
        const done = await c.query("SELECT 1 FROM schema_migrations WHERE name=$1", [f]);
        if (done.rowCount === 0) {
          await c.query(fs.readFileSync(path.join(dir, f), "utf8"));
          await c.query("INSERT INTO schema_migrations(name) VALUES ($1)", [f]);
          applied.push(f);
        }
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await c.end();
  }
  return applied;
}

export async function migrationsComplete(pool: pg.Pool): Promise<boolean> {
  try {
    const r = await pool.query("SELECT count(*)::int AS n FROM schema_migrations");
    return r.rows[0].n >= migrationFiles().length;
  } catch {
    return false; // table missing => not ready
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrate(loadConfig().databaseUrl).then(
    (a) => { process.stdout.write(JSON.stringify({ msg: "migrated", applied: a }) + "\n"); },
    (e) => { process.stderr.write(String(e) + "\n"); process.exit(1); },
  );
}
