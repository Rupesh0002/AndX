/**
 * SYNTHETIC performance fixture (NOT chain-derived correctness evidence).
 *   10,000 accounts (0x..0001 .. 0x..2710, same list as load/accounts.json)
 *   10 deposit events each, amountWei = 1000000  => balance 10000000, nonce 0  (100,000 events)
 * Written to a dedicated database/volume, flagged checkpoint.synthetic = true so the live indexer refuses it.
 * The API reads it through the SAME query code and the SAME index as live data.
 * Deterministic and idempotent (the namespace is wiped and rebuilt in one transaction).
 */
import pg from "pg";
import { loadConfig } from "../config.js";
import { migrate } from "../db/migrate.js";

export const PERF_CONTRACT = "0x000000000000000000000000000000000000f00d";
export const PERF_CHAIN_ID = 31337;
export const PERF_ACCOUNTS = 10_000, PERF_EVENTS_PER = 10, PERF_BLOCKS = 10_000;

export async function seedPerf(databaseUrl: string): Promise<{ accounts: number; events: number; blocks: number }> {
  await migrate(databaseUrl);
  const c = new pg.Client({ connectionString: databaseUrl });
  await c.connect();
  const ns = [PERF_CHAIN_ID, PERF_CONTRACT];
  const hash = (expr: string) => `'0x' || md5('blk:' || ${expr}) || md5('blk2:' || ${expr})`;
  try {
    await c.query("BEGIN");
    for (const t of ["events", "blocks", "accounts", "checkpoint", "retry_jobs"]) await c.query(`DELETE FROM ${t} WHERE chain_id=$1 AND contract=$2`, ns);
    await c.query(`INSERT INTO blocks(chain_id,contract,number,hash,parent_hash)
      SELECT $1,$2,b, ${hash("b::text")}, CASE WHEN b = 1 THEN '0x' || repeat('0',64) ELSE ${hash("(b-1)::text")} END FROM generate_series(1,${PERF_BLOCKS}) b`, ns);
    await c.query(`INSERT INTO accounts(chain_id,contract,owner,balance,nonce)
      SELECT $1,$2,'0x' || lpad(to_hex(n+1),40,'0'), ${PERF_EVENTS_PER}*1000000, 0 FROM generate_series(0,${PERF_ACCOUNTS - 1}) n`, ns);
    // block = k*1000 + (n % 1000) + 1 ; tx index = n / 1000 ; log index 0  -> unique (block,tx,log) per event
    await c.query(`INSERT INTO events(chain_id,contract,block_hash,transaction_hash,log_index,block_number,transaction_index,kind,owner,recipient,amount,nonce)
      SELECT $1,$2, b.hash, '0x' || md5('tx:' || n || ':' || k) || md5('tx2:' || n || ':' || k), 0, b.number, n / 1000, 'deposit',
             '0x' || lpad(to_hex(n+1),40,'0'), NULL, 1000000, NULL
      FROM generate_series(0,${PERF_ACCOUNTS - 1}) n CROSS JOIN generate_series(0,${PERF_EVENTS_PER - 1}) k
      JOIN blocks b ON b.chain_id=$1 AND b.contract=$2 AND b.number = k*1000 + (n % 1000) + 1`, ns);
    await c.query(`INSERT INTO checkpoint(chain_id,contract,deployment_block,block_number,block_hash,total_liability,chain_head,synthetic)
      SELECT $1,$2,0,${PERF_BLOCKS},hash,(${PERF_ACCOUNTS}::numeric*${PERF_EVENTS_PER}*1000000),${PERF_BLOCKS},true FROM blocks WHERE chain_id=$1 AND contract=$2 AND number=${PERF_BLOCKS}`, ns);
    await c.query("COMMIT");
    await c.query("ANALYZE events"); await c.query("ANALYZE accounts");
    const r = await c.query(`SELECT (SELECT count(*) FROM accounts WHERE contract=$1) a, (SELECT count(*) FROM events WHERE contract=$1) e, (SELECT count(*) FROM blocks WHERE contract=$1) b`, [PERF_CONTRACT]);
    return { accounts: Number(r.rows[0].a), events: Number(r.rows[0].e), blocks: Number(r.rows[0].b) };
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
  finally { await c.end(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.env.PERF_DATABASE_URL ?? loadConfig().databaseUrl;
  seedPerf(url).then((r) => console.log(JSON.stringify({ synthetic: true, ...r, contract: PERF_CONTRACT })), (e) => { console.error(e); process.exit(1); });
}
