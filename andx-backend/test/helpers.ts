import pg from "pg";
import { randomBytes } from "node:crypto";
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, toHex, type Hex } from "viem";
import { foundry } from "viem/chains";
import { loadConfig, type Config } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { Store } from "../src/indexer/store.js";
import { Indexer } from "../src/indexer/indexer.js";
import { silentLogger } from "../src/logger.js";
import { viemRpc, type BlockHeader, type ChainRpc, type VaultLog, RpcError } from "../src/chain/rpc.js";
import { deployVault } from "./deployVault.js";
import { eip712Domain, vaultAbi, withdrawTypes } from "../src/chain/abi.js";
import { testAccounts } from "../src/scripts/accounts.js";

export const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://andx:andx@127.0.0.1:5432/postgres";
export const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";

export interface TestDb { url: string; pool: pg.Pool; drop(): Promise<void> }
export async function newDb(): Promise<TestDb> {
  const name = "andx_t_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(ADMIN_URL); url.pathname = "/" + name;
  await migrate(url.toString());
  const cfg = { ...loadConfig(31337), databaseUrl: url.toString() };
  const pool = createPool(cfg, { max: 10 });
  return { url: url.toString(), pool, async drop() {
    await pool.end();
    const a = new pg.Client({ connectionString: ADMIN_URL }); await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end();
  } };
}

export const testCfg = (over: Partial<Config> = {}): Config => ({ ...loadConfig(31337), chainId: 31337, rateLimitMax: 100000, ...over });

// ---------------------------------------------------------------- scripted fake chain
export const sym = (s: string): Hex => keccak256(toHex(s));
export const addr = (n: number): string => "0x" + n.toString(16).padStart(40, "0");

interface FakeBlock { hash: string; parentHash: string }
/** Deterministic scripted chain with fault injection, for reducer/failure tests. */
export class FakeChain implements ChainRpc {
  blocks = new Map<bigint, FakeBlock>();
  logs: VaultLog[] = [];
  failures: Array<Error> = [];          // consumed one per RPC call
  calls = 0;
  headOverride: bigint | null = null;
  logTransform: ((l: VaultLog[]) => VaultLog[]) | null = null;
  headerTransform: ((h: BlockHeader | null) => BlockHeader | null) | null = null;
  onGetLogs: (() => void) | null = null;
  constructor(public chainId = 31337) {}
  private maybeFail() { this.calls++; const f = this.failures.shift(); if (f) throw f; }
  async getChainId() { return this.chainId; }
  async getHead() { this.maybeFail(); if (this.headOverride !== null) return this.headOverride; return [...this.blocks.keys()].reduce((a, b) => (a > b ? a : b), 0n); }
  async getHeader(n: bigint) {
    this.maybeFail();
    const b = this.blocks.get(n);
    const h = b ? { number: n, hash: b.hash, parentHash: b.parentHash } : null;
    return this.headerTransform ? this.headerTransform(h) : h;
  }
  async getVaultLogs(from: bigint, to: bigint) {
    this.maybeFail(); this.onGetLogs?.();
    const l = this.logs.filter((x) => x.blockNumber >= from && x.blockNumber <= to).map((x) => ({ ...x }));
    return this.logTransform ? this.logTransform(l) : l;
  }
  addBlock(n: number, hash: string, parent: string) { this.blocks.set(BigInt(n), { hash, parentHash: parent }); }
  /** Replace everything above `height` (a reorg). */
  truncateAbove(height: number) {
    for (const k of [...this.blocks.keys()]) if (k > BigInt(height)) this.blocks.delete(k);
    this.logs = this.logs.filter((l) => l.blockNumber <= BigInt(height));
  }
  dep(block: number, hash: string, tx: string, owner: string, amount: bigint, logIndex = 0) {
    this.logs.push({ blockNumber: BigInt(block), blockHash: hash, transactionHash: tx, transactionIndex: 0, logIndex, kind: "deposit", owner, recipient: null, amount, nonce: null });
  }
  wd(block: number, hash: string, tx: string, owner: string, recipient: string, amount: bigint, nonce: bigint, logIndex = 0) {
    this.logs.push({ blockNumber: BigInt(block), blockHash: hash, transactionHash: tx, transactionIndex: 0, logIndex, kind: "withdrawal", owner, recipient, amount, nonce });
  }
}
export const rpcErr = (m = "timeout") => new RpcError(m);

export interface Harness { db: TestDb; store: Store; indexer: Indexer; cfg: Config; contract: string; clock: { t: number }; makeIndexer(rpc: ChainRpc): Indexer }
export async function harness(rpc: ChainRpc, contract: string, over: Partial<Config> = {}): Promise<Harness> {
  const db = await newDb();
  const cfg = testCfg({ contractAddress: contract, ...over });
  const store = new Store(db.pool, cfg.chainId, contract);
  const clock = { t: 1_000_000 };
  const make = (r: ChainRpc) => new Indexer({ cfg, pool: db.pool, rpc: r, store, log: silentLogger, contract, now: () => clock.t, jitter: () => 1 });
  return { db, store, cfg, contract, clock, indexer: make(rpc), makeIndexer: make };
}
export async function drain(ix: Indexer, max = 50) { let last; for (let i = 0; i < max; i++) { last = await ix.tick(); if (last.kind === "idle" || last.kind === "stale" || last.kind === "retry_scheduled" || last.kind === "waiting_retry") break; } return last!; }
export async function projection(db: TestDb, owners: string[]) {
  const r = await db.pool.query(`SELECT owner, balance, nonce FROM accounts`);
  const m = new Map(r.rows.map((x) => [x.owner, x]));
  const cp = (await db.pool.query(`SELECT total_liability, block_number, block_hash FROM checkpoint`)).rows[0];
  return { balances: Object.fromEntries(owners.map((o) => [o, m.get(o)?.balance ?? "0"])), nonces: Object.fromEntries(owners.map((o) => [o, m.get(o)?.nonce ?? "0"])), liability: cp.total_liability, cp };
}

// ---------------------------------------------------------------- real chain (anvil)
export const pub = createPublicClient({ chain: foundry, cacheTime: 0, transport: http(RPC_URL) });
export const tc = createTestClient({ chain: foundry, mode: "anvil", transport: http(RPC_URL) });
export const walletFor = (i: number) => createWalletClient({ chain: foundry, transport: http(RPC_URL), account: testAccounts[i]! });
export { testAccounts, vaultAbi, eip712Domain, withdrawTypes, deployVault, viemRpc };

export async function signWithdraw(owner: number, contract: Hex, w: { recipient: Hex; amount: bigint; nonce: bigint; deadline: bigint }, chainId = 31337) {
  return testAccounts[owner]!.signTypedData({ domain: eip712Domain(chainId, contract), types: withdrawTypes, primaryType: "Withdraw",
    message: { owner: testAccounts[owner]!.address, ...w } });
}
export async function sendOk(hash: Hex) { const r = await pub.waitForTransactionReceipt({ hash }); return r; }
