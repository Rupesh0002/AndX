import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { parseEther, type Hex } from "viem";
import { RPC_URL, deployVault, newDb, pub, signWithdraw, testAccounts, vaultAbi, walletFor, type TestDb } from "../helpers.js";

/**
 * REAL process kill: the indexer runs as a child process and is SIGKILLed repeatedly while the chain keeps
 * producing deposits/withdrawals (ranges of 3 blocks => many commit boundaries). After each restart and a final
 * catch-up, the projection must equal on-chain truth: no missing event, no duplicate credit, checkpoint == data.
 */
let db: TestDb; let contract: Hex; let deployBlock: number;
const children: ChildProcess[] = [];
const root = path.resolve(import.meta.dirname, "../..");

function spawnIndexer(): ChildProcess {
  const c = spawn(process.execPath, ["--import", "tsx", "src/indexer/main.ts"], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DATABASE_URL: db.url, RPC_URL, CONTRACT_ADDRESS: contract, DEPLOYMENT_BLOCK: String(deployBlock), POLL_INTERVAL_MS: "50", MAX_BLOCKS_PER_REQUEST: "3", CHAIN_ID: "31337" },
  });
  children.push(c); return c;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function onchain() {
  const out: Record<string, { bal: bigint; nonce: bigint }> = {};
  for (let i = 1; i <= 3; i++) out[testAccounts[i]!.address.toLowerCase()] = {
    bal: await pub.readContract({ address: contract, abi: vaultAbi, functionName: "balances", args: [testAccounts[i]!.address] }),
    nonce: await pub.readContract({ address: contract, abi: vaultAbi, functionName: "nonces", args: [testAccounts[i]!.address] }) };
  return out;
}

beforeAll(async () => { db = await newDb(); const d = await deployVault(RPC_URL); contract = d.contract; deployBlock = d.deploymentBlock; });
afterAll(async () => { for (const c of children) c.kill("SIGKILL"); await sleep(200); await db.drop(); });

describe("indexer process killed repeatedly (SIGKILL) while the chain advances", () => {
  it("converges to on-chain truth with no loss/duplication", async () => {
    let ix = spawnIndexer();
    let kills = 0;
    const nonces = [0n, 0n, 0n];
    for (let round = 0; round < 12; round++) {
      const i = round % 3, acct = testAccounts[i + 1]!;
      await walletFor(i + 1).writeContract({ address: contract, abi: vaultAbi, functionName: "deposit", value: parseEther("1") + BigInt(round) });
      if (round % 2 === 1) { // a withdrawal relayed by another account
        const auth = { owner: acct.address, recipient: testAccounts[4]!.address, amount: parseEther("0.1") + 1n, nonce: nonces[i]!, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600) };
        const sig = await signWithdraw(i + 1, contract, { recipient: auth.recipient, amount: auth.amount, nonce: auth.nonce, deadline: auth.deadline });
        await walletFor(0).writeContract({ address: contract, abi: vaultAbi, functionName: "withdraw", args: [auth, sig] }); nonces[i]!++;
      }
      if (round % 3 === 2) { ix.kill("SIGKILL"); kills++; await sleep(80 + round * 7); ix = spawnIndexer(); }   // kill at arbitrary points
    }
    ix.kill("SIGKILL"); kills++; await sleep(150); ix = spawnIndexer();
    // wait for catch-up
    const head = await pub.getBlockNumber();
    const t0 = Date.now();
    for (;;) {
      const cp = (await db.pool.query("SELECT block_number FROM checkpoint")).rows[0];
      if (cp && BigInt(cp.block_number) >= head) break;
      if (Date.now() - t0 > 30_000) throw new Error("indexer did not catch up");
      await sleep(100);
    }
    ix.kill("SIGKILL");
    expect(kills).toBeGreaterThanOrEqual(5);
    const truth = await onchain();
    for (const [o, v] of Object.entries(truth)) {
      const a = (await db.pool.query("SELECT balance, nonce FROM accounts WHERE owner=$1", [o])).rows[0];
      expect(a.balance, o).toBe(v.bal.toString()); expect(a.nonce, o).toBe(v.nonce.toString());
    }
    const liab = await pub.readContract({ address: contract, abi: vaultAbi, functionName: "totalLiability" });
    const cp = (await db.pool.query("SELECT total_liability FROM checkpoint")).rows[0];
    expect(cp.total_liability).toBe(liab.toString());
    expect((await db.pool.query("SELECT sum(balance)::text s FROM accounts")).rows[0].s).toBe(liab.toString());
    // no duplicate events: exactly 12 deposits + 6 withdrawals
    const n = (await db.pool.query("SELECT kind, count(*)::int c FROM events GROUP BY kind")).rows;
    expect(Object.fromEntries(n.map((r) => [r.kind, r.c]))).toEqual({ deposit: 12, withdrawal: 6 });
    const dup = (await db.pool.query("SELECT count(*)::int c FROM (SELECT transaction_hash, log_index FROM events GROUP BY 1,2 HAVING count(*)>1) d")).rows[0].c;
    expect(dup).toBe(0);
  }, 120_000);

  it("a second indexer process for the same namespace refuses to start (exit code 2)", async () => {
    const a = spawnIndexer(); await sleep(2500);
    const b = spawnIndexer();
    const code: number | null = await new Promise((r) => { b.on("exit", r); setTimeout(() => r(null), 8000); });
    expect(code).toBe(2);
    a.kill("SIGKILL");
  }, 30_000);
});
