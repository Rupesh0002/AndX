/** `npm start`: one process = migrate the database, then run the chain indexer and the HTTP API together. */
import { loadConfig, requireContract } from "./config.js";
import { migrate } from "./db/migrate.js";

const cfg = loadConfig();
requireContract(cfg);               // fail fast if CONTRACT_ADDRESS is missing
await migrate(cfg.databaseUrl);     // create/upgrade tables once, before either part starts
// Both parts run forever; if either one crashes, the whole process exits so the problem is visible.
await Promise.all([import("./indexer/main.js"), import("./api/main.js")]);
