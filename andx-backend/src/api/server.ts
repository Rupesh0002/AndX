import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import type pg from "pg";
import type { Config } from "../config.js";
import { normalizeAddress } from "../lib/address.js";
import { migrationsComplete } from "../db/migrate.js";
import { BadCursor, decodeCursor, encodeCursor } from "./cursor.js";
import { getAccount, getHistory, healthSnapshot } from "./queries.js";

export async function buildServer(cfg: Config, pool: pg.Pool, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024, maxParamLength: 100, connectionTimeout: 10_000, requestTimeout: 10_000 });
  const stale = { staleLagBlocks: cfg.staleLagBlocks, heartbeatStaleMs: cfg.heartbeatStaleMs };
  const contract = cfg.contractAddress;

  // CORS for the local web app only (read API is public data; no credentials, no cookies).
  app.addHook("onRequest", async (req, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    if (req.method === "OPTIONS") return reply.code(204).send();
  });

  await app.register(rateLimit, { // must be awaited BEFORE routes are declared, or routes are not covered
    max: cfg.rateLimitMax, timeWindow: cfg.rateLimitWindowMs, allowList: (req) => req.url === "/health",
    errorResponseBuilder: (_req, ctx) => ({ code: "RATE_LIMITED", message: `rate limit exceeded, retry in ${ctx.after}`, statusCode: 429 }),
  });

  app.get("/health", async (_req, reply) => {
    let dbUp = false, migrated = false;
    try { await pool.query("SELECT 1"); dbUp = true; migrated = await migrationsComplete(pool); } catch { /* reported below */ }
    if (!dbUp || !migrated) return reply.code(503).send({ ready: false, db: dbUp ? "up" : "down", migrations: migrated ? "complete" : "pending" });
    const snap = await healthSnapshot(pool, cfg.chainId, contract, stale).catch(() => null);
    if (!snap) return reply.code(503).send({ ready: false, db: "up", migrations: "complete", indexer: "unreadable" });
    return { ready: true, db: "up", migrations: "complete", chainId: cfg.chainId, contract,
      status: !snap.initialised ? "indexer_starting" : snap.stale ? "stale" : "ok", indexer: snap };
  });

  const resolveAddress = (raw: string, reply: { code(n: number): { send(b: unknown): unknown } }) => {
    const a = normalizeAddress(raw);
    if (!a) { reply.code(400).send({ code: "BAD_ADDRESS", message: "address must be a valid 20-byte hex address" }); return null; }
    return a;
  };

  app.get<{ Params: { address: string } }>("/v1/accounts/:address", async (req, reply) => {
    const address = resolveAddress(req.params.address, reply);
    if (!address) return;
    const v = await getAccount(pool, cfg.chainId, contract, address, stale);
    if (!v) return reply.code(503).send({ code: "NOT_READY", message: "indexer has not initialised" });
    return { address: v.address, balanceWei: v.balanceWei, nonce: v.nonce, indexedBlock: Number(v.indexedBlock), indexedHash: v.indexedHash,
      chainHead: Number(v.chainHead), stale: v.stale, ...(v.staleReason ? { staleReason: v.staleReason } : {}), ...(v.synthetic ? { synthetic: true } : {}) };
  });

  app.get<{ Params: { address: string }; Querystring: { limit?: string; cursor?: string } }>("/v1/accounts/:address/history", async (req, reply) => {
    const address = resolveAddress(req.params.address, reply);
    if (!address) return;
    const q = req.query as Record<string, unknown>;
    if (Object.keys(q).some((k) => k !== "limit" && k !== "cursor")) return reply.code(400).send({ code: "BAD_QUERY", message: "unknown query parameter" });
    let limit = 50;
    if (q.limit !== undefined) {
      if (typeof q.limit !== "string" || !/^\d{1,3}$/.test(q.limit)) return reply.code(400).send({ code: "BAD_LIMIT", message: "limit must be an integer 1..100" });
      limit = Number(q.limit);
      if (limit < 1 || limit > 100) return reply.code(400).send({ code: "BAD_LIMIT", message: "limit must be an integer 1..100" });
    }
    let cursor = null;
    if (q.cursor !== undefined) {
      if (typeof q.cursor !== "string") return reply.code(400).send({ code: "BAD_CURSOR", message: "malformed cursor" });
      try {
        const p = decodeCursor(q.cursor, cfg.cursorSecret, { a: address, ch: cfg.chainId, c: contract });
        cursor = { snapshot: { number: p.sn, hash: p.sh }, boundary: p.b };
      } catch (e) {
        if (e instanceof BadCursor) return reply.code(400).send({ code: "BAD_CURSOR", message: "malformed or foreign cursor" });
        throw e;
      }
    }
    const r = await getHistory(pool, cfg.chainId, contract, address, limit, cursor, stale);
    if (!r.ok) {
      if (r.reason === "CURSOR_REORG") return reply.code(409).send({ code: "CURSOR_REORG", message: "snapshot is no longer canonical; restart pagination" });
      return reply.code(503).send({ code: "NOT_READY", message: "indexer has not initialised" });
    }
    const last = r.items[r.items.length - 1];
    const nextCursor = r.hasMore && last
      ? encodeCursor({ v: 1, a: address, ch: cfg.chainId, c: contract, sn: r.snapshot.number, sh: r.snapshot.hash,
          b: [last.blockNumber, last.transactionIndex, last.logIndex] }, cfg.cursorSecret)
      : null;
    return { items: r.items.map((i) => ({ ...i, blockNumber: Number(i.blockNumber) })), nextCursor, indexedBlock: Number(r.snapshot.number), indexedHash: r.snapshot.hash,
      stale: r.stale, ...(r.staleReason ? { staleReason: r.staleReason } : {}), ...(r.synthetic ? { synthetic: true } : {}) };
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) => {
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ code: err.code ?? "BAD_REQUEST", message: err.message });
    // pool exhaustion / statement timeout / DB down => explicit backpressure signal, never a hang
    const transient = /timeout|too many|terminating|ECONNREFUSED|Connection terminated/i.test(err.message);
    if (transient) return reply.code(503).header("retry-after", "1").send({ code: "OVERLOADED", message: "temporarily unavailable" });
    app.log.error(err);
    return reply.code(500).send({ code: "INTERNAL", message: "internal error" });
  });
  return app;
}
