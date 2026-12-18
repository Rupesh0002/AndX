import pg from "pg";

/**
 * Single-writer ownership. A session-level Postgres advisory lock is held on a dedicated connection
 * for the life of the indexer. A second indexer for the same (chain,contract) fails to acquire it and exits.
 * If the connection drops, Postgres releases the lock and `onLost` fires. Even then, Store.commitRange's
 * FOR UPDATE + compare-and-set on the checkpoint row prevents a zombie writer from corrupting state.
 */
export class WriterLock {
  private client: pg.Client | null = null;
  constructor(private readonly databaseUrl: string, private readonly key: string) {}

  async acquire(onLost: (e: Error) => void): Promise<boolean> {
    const c = new pg.Client({ connectionString: this.databaseUrl, application_name: "andx-indexer-lock" });
    await c.connect();
    const r = await c.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [this.key]);
    if (!r.rows[0].ok) { await c.end(); return false; }
    c.on("error", (e) => onLost(e));
    c.on("end", () => onLost(new Error("lock connection ended")));
    this.client = c;
    return true;
  }

  async release(): Promise<void> {
    const c = this.client; this.client = null;
    if (c) { c.removeAllListeners("end"); await c.end().catch(() => {}); }
  }
}
