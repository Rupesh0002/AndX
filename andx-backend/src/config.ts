import fs from "node:fs";
import { profileFor } from "./chain/chains.js";

function env(name: string, def?: string): string {
  const v = process.env[name] ?? def;
  if (v === undefined) throw new Error(`missing env ${name}`);
  return v;
}
const int = (name: string, def: number) => {
  const n = Number(env(name, String(def)));
  if (!Number.isInteger(n) || n < 0) throw new Error(`bad int env ${name}`);
  return n;
};

export interface Config {
  databaseUrl: string;
  rpcUrl: string;
  chainId: number;
  contractAddress: string; // CONTRACT_ADDRESS, lowercased
  deploymentBlock: number; // DEPLOYMENT_BLOCK: first block the indexer scans
  apiPort: number;
  apiHost: string;
  dbPoolMax: number;
  statementTimeoutMs: number;
  cursorSecret: string;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  maxBlocksPerRequest: number;
  maxReorgDepth: number;
  pollIntervalMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  retryMaxAttempts: number;
  staleLagBlocks: number;
  heartbeatStaleMs: number;
}

/** CHAIN_ID (or the override) selects a chain profile (src/chain/chains.ts); per-chain defaults come from there, env vars still win. */
export function loadConfig(chainIdOverride?: number): Config {
  const chainId = chainIdOverride ?? int("CHAIN_ID", 31337);
  const p = profileFor(chainId);
  return {
    databaseUrl: env("DATABASE_URL", "postgres://andx:andx@127.0.0.1:5432/andx"),
    rpcUrl: env("RPC_URL", "http://127.0.0.1:8545"),
    chainId,
    contractAddress: (process.env.CONTRACT_ADDRESS ?? "").trim().toLowerCase(),
    deploymentBlock: int("DEPLOYMENT_BLOCK", 0),
    apiPort: int("API_PORT", 8080),
    apiHost: env("API_HOST", "0.0.0.0"),
    dbPoolMax: int("DB_POOL_MAX", 20),
    statementTimeoutMs: int("STATEMENT_TIMEOUT_MS", 3000),
    cursorSecret: env("CURSOR_SECRET", "dev-only-cursor-secret-change-me"),
    rateLimitMax: int("RATE_LIMIT_MAX", 600),
    rateLimitWindowMs: int("RATE_LIMIT_WINDOW_MS", 60_000),
    maxBlocksPerRequest: int("MAX_BLOCKS_PER_REQUEST", p.maxBlocksPerRequest),
    maxReorgDepth: int("MAX_REORG_DEPTH", p.maxReorgDepth),
    pollIntervalMs: int("POLL_INTERVAL_MS", p.pollIntervalMs),
    retryBaseMs: int("RETRY_BASE_MS", p.retryBaseMs),
    retryMaxMs: int("RETRY_MAX_MS", p.retryMaxMs),
    retryMaxAttempts: int("RETRY_MAX_ATTEMPTS", p.retryMaxAttempts),
    staleLagBlocks: int("STALE_LAG_BLOCKS", p.staleLagBlocks),
    heartbeatStaleMs: int("HEARTBEAT_STALE_MS", p.heartbeatStaleMs),
  };
}

/** The indexer and API cannot run without the contract to watch: fail fast with a clear message. */
export function requireContract(cfg: Config): string {
  if (!/^0x[0-9a-f]{40}$/.test(cfg.contractAddress)) throw new Error("CONTRACT_ADDRESS is missing or invalid in .env (deploy from andx-solidity, then set CONTRACT_ADDRESS and DEPLOYMENT_BLOCK)");
  return cfg.contractAddress;
}
