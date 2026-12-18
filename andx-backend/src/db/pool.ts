import pg from "pg";
import type { Config } from "../config.js";

// NUMERIC must stay a decimal STRING end to end (never JS Number). pg already returns strings for
// numeric/int8; we make that explicit so a future parser change cannot silently lose precision.
pg.types.setTypeParser(1700, (v) => v);
pg.types.setTypeParser(20, (v) => v);

export function createPool(cfg: Config, opts: { max?: number; statementTimeoutMs?: number; applicationName?: string } = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString: cfg.databaseUrl,
    max: opts.max ?? cfg.dbPoolMax,
    connectionTimeoutMillis: 2000, // bounded wait for a pooled connection -> fast 503, not an unbounded queue
    idleTimeoutMillis: 30_000,
    statement_timeout: opts.statementTimeoutMs ?? cfg.statementTimeoutMs,
    application_name: opts.applicationName ?? "andx",
  });
  pool.on("error", (e) => process.stderr.write(`pg pool error: ${e.message}\n`));
  return pool;
}

export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>, isolation = "READ COMMITTED", readOnly = false): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query(`BEGIN ISOLATION LEVEL ${isolation}${readOnly ? " READ ONLY" : ""}`);
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
