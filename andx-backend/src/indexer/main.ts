import { loadConfig, requireContract } from "../config.js";
import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { logger } from "../logger.js";
import { viemRpc } from "../chain/rpc.js";
import { Store } from "./store.js";
import { Indexer } from "./indexer.js";
import { WriterLock } from "./lock.js";

const cfg = loadConfig();
const contract = requireContract(cfg);
const deploymentBlock = BigInt(cfg.deploymentBlock);

await migrate(cfg.databaseUrl);
const lock = new WriterLock(cfg.databaseUrl, `andx:indexer:${cfg.chainId}:${contract}`);
const ac = new AbortController();
const got = await lock.acquire((e) => { logger.error("writer_lock_lost", { error: e.message }); ac.abort(); process.exitCode = 1; });
if (!got) { logger.error("another_indexer_owns_checkpoint", { contract }); process.exit(2); }

const pool = createPool(cfg, { max: 4, applicationName: "andx-indexer" });
const store = new Store(pool, cfg.chainId, contract);
const indexer = new Indexer({ cfg, pool, rpc: viemRpc(cfg.rpcUrl), store, log: logger, contract });

// Boot may race the chain container: retry start() with a bounded backoff.
for (let i = 0; ; i++) {
  try { await indexer.start(deploymentBlock); break; }
  catch (e) { logger.warn("start_retry", { error: (e as Error).message, attempt: i }); if (i > 30) throw e; await new Promise((r) => setTimeout(r, 2000)); }
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => ac.abort());
logger.info("indexer_running", { contract, chainId: cfg.chainId, deploymentBlock, pollMs: cfg.pollIntervalMs });
await indexer.run(ac.signal, cfg.pollIntervalMs);
await lock.release(); await pool.end();
