import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { parseEther, type Hex } from "viem";
import { drain, harness, pub, projection, signWithdraw, tc, testAccounts, vaultAbi, viemRpc, walletFor, RPC_URL, deployVault, type Harness } from "../helpers.js";
import { buildServer } from "../../src/api/server.js";

const lc = (a: string) => a.toLowerCase();
const [alice, bob, carol] = [testAccounts[1]!, testAccounts[2]!, testAccounts[3]!];
let h: Harness; let contract: Hex; let app: Awaited<ReturnType<typeof buildServer>>;

async function deposit(i: number, amount: bigint) { const w = walletFor(i); const hash = await w.writeContract({ address: contract, abi: vaultAbi, functionName: "deposit", value: amount }); return pub.waitForTransactionReceipt({ hash }); }
async function withdrawTx(submitter: number, owner: number, rcpt: Hex, amount: bigint, nonce: bigint) {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const auth = { owner: testAccounts[owner]!.address, recipient: rcpt, amount, nonce, deadline };
  const sig = await signWithdraw(owner, contract, { recipient: rcpt, amount, nonce, deadline });
  const hash = await walletFor(submitter).writeContract({ address: contract, abi: vaultAbi, functionName: "withdraw", args: [auth, sig] });
  return pub.waitForTransactionReceipt({ hash });
}
async function fundedSubmitters(n: number) {
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const { createWalletClient, http } = await import("viem");
  const { foundry } = await import("viem/chains");
  const subs = Array.from({ length: n }, () => privateKeyToAccount(generatePrivateKey()));
  for (const x of subs) await tc.setBalance({ address: x.address, value: parseEther("10") });
  return subs.map((x) => createWalletClient({ chain: foundry, transport: http(RPC_URL), account: x }));
}
const randAddr = () => ("0x" + [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, "0")).join("")) as Hex;
const acct = async (a: string) => (await app.inject(`/v1/accounts/${a}`)).json();

beforeAll(async () => {
  const d = await deployVault(RPC_URL); contract = d.contract;
  const rpc = viemRpc(RPC_URL);
  h = await harness(rpc, contract);
  app = await buildServer(h.cfg, h.db.pool);
  await h.indexer.start(BigInt(d.deploymentBlock));
});
afterAll(async () => { await app?.close(); await h?.db.drop(); });

describe("end-to-end on a real local chain (anvil, chainId 31337)", () => {
  it("deposit -> third-party-submitted withdrawal -> indexed balance/nonce/history; amounts above 2^53 stay exact", async () => {
    const big = (1n << 53n) + 12345n * 10n ** 9n + 7n; // > 2^53 wei, not a JS Number
    await deposit(1, big);
    const before = await pub.getBalance({ address: carol.address });
    const rc = await withdrawTx(4, 1, carol.address, big - 1n, 0n); // relayer = account 4, owner = account 1
    expect(rc.status).toBe("success");
    expect(await pub.getBalance({ address: carol.address }) - before).toBe(big - 1n);
    await drain(h.indexer);
    const a = await acct(alice.address);
    expect(a.balanceWei).toBe("1"); expect(a.nonce).toBe("1"); expect(a.stale).toBe(false);
    expect(typeof a.balanceWei).toBe("string");
    const hist = (await app.inject(`/v1/accounts/${alice.address}/history`)).json();
    expect(hist.items.map((i: any) => i.kind)).toEqual(["withdrawal", "deposit"]);
    expect(hist.items[1].amountWei).toBe(big.toString());
    expect(BigInt(hist.items[1].amountWei)).toBeGreaterThan(2n ** 53n);
    expect(hist.items[0]).toMatchObject({ recipient: lc(carol.address), nonce: "0", owner: lc(alice.address) });
    // chain truth == projection
    expect(await pub.readContract({ address: contract, abi: vaultAbi, functionName: "balances", args: [alice.address] })).toBe(1n);
    expect((await projection(h.db, [])).liability).toBe((await pub.readContract({ address: contract, abi: vaultAbi, functionName: "totalLiability" })).toString());
  });

  it("20 submitters race the SAME signed withdrawal: exactly one succeeds; receipts, events, balance and recipient delta reconcile", async () => {
    await deposit(2, parseEther("5"));
    const rcpt = randAddr();
    const amount = parseEther("2");
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const nonce = await pub.readContract({ address: contract, abi: vaultAbi, functionName: "nonces", args: [bob.address] });
    const auth = { owner: bob.address, recipient: rcpt, amount, nonce, deadline };
    const sig = await signWithdraw(2, contract, { recipient: rcpt, amount, nonce, deadline });
    // 20 distinct pre-funded submitters (fresh funded EOAs) so relayer nonce conflicts can't mask app behaviour
    const subs = await fundedSubmitters(20);
    await tc.setAutomine(false);
    const hashes = await Promise.all(subs.map((w) => w
      .writeContract({ address: contract, abi: vaultAbi, functionName: "withdraw", args: [auth, sig], gas: 300_000n })));
    await tc.mine({ blocks: 1 });
    await tc.setAutomine(true);
    const receipts = await Promise.all(hashes.map((x) => pub.getTransactionReceipt({ hash: x })));
    const ok = receipts.filter((r) => r.status === "success");
    expect(ok).toHaveLength(1);
    expect(receipts.filter((r) => r.status === "reverted")).toHaveLength(19);
    expect(await pub.getBalance({ address: rcpt })).toBe(amount); // recipient delta == one payout
    expect(await pub.readContract({ address: contract, abi: vaultAbi, functionName: "balances", args: [bob.address] })).toBe(parseEther("3"));
    await drain(h.indexer);
    const hist = (await app.inject(`/v1/accounts/${bob.address}/history`)).json();
    expect(hist.items.filter((i: any) => i.kind === "withdrawal")).toHaveLength(1); // reverted txs left no events
    const b = await acct(bob.address);
    expect(b.balanceWei).toBe(parseEther("3").toString()); expect(b.nonce).toBe((nonce + 1n).toString());
  });

  it("different signatures competing for the same balance: aggregate withdrawals never exceed deposits", async () => {
    await deposit(3, parseEther("1"));
    const r = [randAddr(), randAddr(), randAddr()];
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const nonce = await pub.readContract({ address: contract, abi: vaultAbi, functionName: "nonces", args: [carol.address] });
    const subs = await fundedSubmitters(3);
    await tc.setAutomine(false);
    for (let k = 0; k < 3; k++) { // three DIFFERENT signed auths, all nonce n, each wanting 0.6 ETH of a 1 ETH balance
      const auth = { owner: carol.address, recipient: r[k]!, amount: parseEther("0.6"), nonce, deadline };
      const sig = await signWithdraw(3, contract, { recipient: r[k]!, amount: parseEther("0.6"), nonce, deadline });
      await subs[k]!.writeContract({ address: contract, abi: vaultAbi, functionName: "withdraw", args: [auth, sig], gas: 300_000n });
    }
    await tc.mine({ blocks: 1 }); await tc.setAutomine(true);
    let paid = 0n;
    for (const x of r) paid += await pub.getBalance({ address: x });
    expect(paid).toBeLessThanOrEqual(parseEther("1"));
    expect(paid).toBe(parseEther("0.6")); // exactly one of the three won
  });
});

describe("REAL chain reorg via evm_snapshot/evm_revert + replacement blocks", () => {
  it("revert 3 blocks incl. a withdrawal; indexer rolls back, applies replacement branch, cursor snapshot gets 409", async () => {
    await drain(h.indexer);
    const snapId = await tc.snapshot();
    const head0 = await pub.getBlockNumber();
    await deposit(1, parseEther("1"));                             // block +1  (orphan)
    await withdrawTx(4, 1, carol.address, parseEther("0.25"), await pub.readContract({ address: contract, abi: vaultAbi, functionName: "nonces", args: [alice.address] })); // +2 (orphan)
    await deposit(2, parseEther("0.5"));                           // +3 (orphan)
    await drain(h.indexer);
    const aBefore = await acct(alice.address);
    expect(aBefore.indexedBlock).toBe(Number(head0) + 3);
    const page1 = (await app.inject(`/v1/accounts/${alice.address}/history?limit=1`)).json();
    expect(page1.nextCursor).toBeTruthy();

    await tc.revert({ id: snapId });                               // chain forgets those 3 blocks
    await deposit(1, parseEther("0.125"));                         // replacement block +1 (different content)
    await tc.mine({ blocks: 2 });                                  // +2, +3 (empty, new hashes)
    const r = await h.indexer.tick();
    expect(r).toMatchObject({ kind: "rolled_back" });
    await drain(h.indexer);

    // projection == contract truth after the reorg
    for (const o of [alice, bob, carol]) {
      const onchain = await pub.readContract({ address: contract, abi: vaultAbi, functionName: "balances", args: [o.address] });
      const nonce = await pub.readContract({ address: contract, abi: vaultAbi, functionName: "nonces", args: [o.address] });
      const v = await acct(o.address);
      expect(v.balanceWei).toBe(onchain.toString()); expect(v.nonce).toBe(nonce.toString());
    }
    const liability = await pub.readContract({ address: contract, abi: vaultAbi, functionName: "totalLiability" });
    expect((await projection(h.db, [])).liability).toBe(liability.toString());
    // the orphaned withdrawal is gone from history
    const hist = (await app.inject(`/v1/accounts/${alice.address}/history?limit=100`)).json();
    expect(hist.items.some((i: any) => i.blockNumber > Number(head0) && i.kind === "withdrawal")).toBe(false);
    // old cursor => 409 CURSOR_REORG
    const stale = await app.inject(`/v1/accounts/${alice.address}/history?limit=1&cursor=${page1.nextCursor}`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe("CURSOR_REORG");
  });

  it("reorg deeper than 3 halts the indexer as stale; /health says so", async () => {
    await drain(h.indexer);
    const snapId = await tc.snapshot();
    for (let i = 0; i < 4; i++) await deposit(1, parseEther("0.01"));
    await drain(h.indexer);
    await tc.revert({ id: snapId });
    await deposit(2, parseEther("0.02")); await tc.mine({ blocks: 4 });
    const r = await h.indexer.tick();
    expect(r).toMatchObject({ kind: "stale", reason: "DEEP_REORG_BEYOND_3" });
    const health = (await app.inject("/health")).json();
    expect(health).toMatchObject({ ready: true, status: "stale", indexer: { stale: true, staleReason: "DEEP_REORG_BEYOND_3" } });
    expect((await acct(alice.address)).stale).toBe(true);
  });
});
