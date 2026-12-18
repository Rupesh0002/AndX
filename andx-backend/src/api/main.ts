import { loadConfig, requireContract } from "../config.js";
import { createPool } from "../db/pool.js";
import { migrate } from "../db/migrate.js";
import { logger } from "../logger.js";
import { buildServer } from "./server.js";

const cfg = loadConfig();
requireContract(cfg);
await migrate(cfg.databaseUrl);               // health reports 503 until this finishes
const pool = createPool(cfg, { applicationName: "andx-api" });
const app = await buildServer(cfg, pool, { logger: false });
await app.listen({ port: cfg.apiPort, host: cfg.apiHost });
logger.info("api_listening", { port: cfg.apiPort, contract: cfg.contractAddress, chainId: cfg.chainId, poolMax: cfg.dbPoolMax });
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, async () => { await app.close(); await pool.end(); process.exit(0); });
