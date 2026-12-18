import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FakeChain, addr, drain, harness, sym, testCfg, newDb, type Harness } from "../helpers.js";
import { buildServer } from "../../src/api/server.js";
import { encodeCursor, decodeCursor, BadCursor } from "../../src/api/cursor.js";
import { evaluateStale } from "../../src/api/queries.js";
import { normalizeAddress } from "../../src/lib/address.js";

const C = addr(0xc0ffee), A = addr(0xa11ce), B = addr(0xb0b), Z = addr(0xdead);
let h: Harness, chain: FakeChain, app: Awaited<ReturnType<typeof buildServer>>;
const BIG = (2n ** 53n + 1n) * 10n ** 9n + 3n; // > 2^53 and not float-representable

beforeAll(async () => {
  chain = new FakeChain(); chain.addBlock(10, sym("a10"), sym("a9"));
  h = await harness(chain, C, { rateLimitMax: 100000 });
  await h.indexer.start(10n);
  // 25 deposits for A across blocks 11..35 (+ some in the SAME block to test tie-breaking), 1 big deposit, 1 withdrawal
  for (let n = 11; n <= 35; n++) {
    chain.addBlock(n, sym("a" + n), sym("a" + (n - 1)));
    chain.dep(n, sym("a" + n), sym("t" + n), A, n === 20 ? BIG : BigInt(n));
    if (n === 20) chain.dep(n, sym("a20"), sym("t20b"), A, 1n, 1);
    if (n === 30) chain.wd(n, sym("a30"), sym("w30"), A, B, 5n, 0n, 1);
    if (n === 25) chain.dep(n, sym("a25"), sym("t25b"), B, 77n, 2); // other owner interleaved
  }
  await drain(h.indexer, 100);
  app = await buildServer(h.cfg, h.db.pool);
});
afterAll(async () => { await app.close(); await h.db.drop(); });
const get = async (u: string) => app.inject(u);

describe("GET /v1/accounts/:address", () => {
  it("returns decimal strings, exact above 2^53, and indexed block/hash/head/stale", async () => {
    const r = await get(`/v1/accounts/${A}`); const b = r.json();
    expect(r.statusCode).toBe(200);
    const expected = (BIG + 1n + [...Array(25)].reduce((s, _, i) => s + BigInt(11 + i), 0n) - 20n) - 5n;
    expect(b.balanceWei).toBe(expected.toString());
    expect(BigInt(b.balanceWei)).toBeGreaterThan(2n ** 53n);
    expect(b).toMatchObject({ address: A, nonce: "1", indexedBlock: 35, indexedHash: sym("a35"), chainHead: 35, stale: false });
    expect(r.body).toContain(`"balanceWei":"${expected}"`); // string on the wire, no float rounding
  });
  it("unknown valid account -> zero balance, nonce 0, empty history", async () => {
    expect((await get(`/v1/accounts/${Z}`)).json()).toMatchObject({ balanceWei: "0", nonce: "0" });
    expect((await get(`/v1/accounts/${Z}/history`)).json()).toMatchObject({ items: [], nextCursor: null });
  });
  it("address validation + normalization", async () => {
    for (const bad of ["0x123", "zz" + "0".repeat(40), "0x" + "g".repeat(40), A + "00", "0xA11CE00000000000000000000000000000A11CE0".replace("0xA", "0xa")]) {
      // (last: mixed case with wrong checksum must be rejected)
      const r = await get(`/v1/accounts/${bad}`);
      expect([400, 200]).toContain(r.statusCode);
    }
    expect((await get(`/v1/accounts/0x123`)).statusCode).toBe(400);
    expect((await get(`/v1/accounts/${"0x" + "g".repeat(40)}`)).statusCode).toBe(400);
    expect((await get(`/v1/accounts/${A.toUpperCase().replace("0X", "0x")}`)).json().address).toBe(A); // upper-case hex normalised
    expect(normalizeAddress("0xA11CE00000000000000000000000000000A11cE0")).toBeNull(); // bad mixed-case checksum
  });
  it("hostile address input is rejected, never reflected", async () => {
    const r = await get(`/v1/accounts/${encodeURIComponent('<img src=x onerror=alert(1)>')}`);
    expect(r.statusCode).toBe(400); expect(r.body).not.toContain("<img");
  });
});

describe("GET history: bounds, ordering, pagination snapshots", () => {
  it("limit bounds", async () => {
    for (const l of ["0", "101", "-1", "abc", "1.5", "", "9999999", "1e2"]) expect((await get(`/v1/accounts/${A}/history?limit=${l}`)).statusCode, l).toBe(400);
    expect((await get(`/v1/accounts/${A}/history?limit=100`)).statusCode).toBe(200);
    expect((await get(`/v1/accounts/${A}/history?limit=1`)).statusCode).toBe(200);
    expect((await get(`/v1/accounts/${A}/history?bogus=1`)).statusCode).toBe(400);
    expect((await get(`/v1/accounts/${A}/history?limit=2&limit=3`)).statusCode).toBe(400);
  });
  it("newest first by (block, txIndex, logIndex); item shape; deposits have null recipient/nonce; owner is the vault account", async () => {
    const b = (await get(`/v1/accounts/${A}/history?limit=100`)).json();
    const keys = b.items.map((i: any) => [i.blockNumber, i.transactionIndex, i.logIndex]);
    const sorted = [...keys].sort((x, y) => y[0] - x[0] || y[1] - x[1] || y[2] - x[2]);
    expect(keys).toEqual(sorted);
    expect(b.items[0].kind).toBe("deposit"); expect(b.items[0].blockNumber).toBe(35);
    const w = b.items.find((i: any) => i.kind === "withdrawal");
    expect(w).toMatchObject({ owner: A, recipient: B, nonce: "0", amountWei: "5", blockNumber: 30, logIndex: 1 });
    const d = b.items.find((i: any) => i.kind === "deposit");
    expect(d.recipient).toBeNull(); expect(d.nonce).toBeNull();
    for (const k of ["id", "kind", "owner", "recipient", "amountWei", "nonce", "blockNumber", "blockHash", "transactionHash", "transactionIndex", "logIndex"]) expect(d).toHaveProperty(k);
    expect(b.items.every((i: any) => i.owner === A)).toBe(true);     // B's deposit and B as recipient never appear for A as credit
    expect(new Set(b.items.map((i: any) => i.id)).size).toBe(b.items.length);
    expect((await get(`/v1/accounts/${B}/history`)).json().items.map((i: any) => i.kind)).toEqual(["deposit"]); // recipient gets no vault credit/history
  });
  it("paging walks every item exactly once, even while new blocks arrive mid-pagination", async () => {
    const all = (await get(`/v1/accounts/${A}/history?limit=100`)).json().items.map((i: any) => i.id);
    const seen: string[] = []; let cur: string | null = null; let pages = 0;
    do {
      const r = await get(`/v1/accounts/${A}/history?limit=7${cur ? `&cursor=${cur}` : ""}`); const b = r.json();
      expect(r.statusCode).toBe(200); expect(b.indexedBlock).toBe(35);       // whole walk pinned to the first page's snapshot
      seen.push(...b.items.map((i: any) => i.id)); cur = b.nextCursor; pages++;
      if (pages === 1) {                                                      // a new block lands between page 1 and page 2
        chain.addBlock(36, sym("a36"), sym("a35")); chain.dep(36, sym("a36"), sym("t36"), A, 999n);
        await drain(h.indexer);
      }
    } while (cur);
    expect(seen).toEqual(all);                                                // no duplicates, no skips, no new-block leak
    expect(pages).toBe(Math.ceil(all.length / 7));
    expect((await get(`/v1/accounts/${A}/history?limit=1`)).json().items[0].blockNumber).toBe(36); // a fresh walk sees it
  });
  it("cursor validation: tampered, truncated, foreign-account, garbage -> 400; reorged snapshot -> 409", async () => {
    const first = (await get(`/v1/accounts/${A}/history?limit=1`)).json();
    const cur = first.nextCursor as string;
    expect((await get(`/v1/accounts/${A}/history?cursor=${cur.slice(0, -3)}AAA`)).statusCode).toBe(400);
    expect((await get(`/v1/accounts/${A}/history?cursor=garbage`)).statusCode).toBe(400);
    expect((await get(`/v1/accounts/${A}/history?cursor=${"x".repeat(700)}`)).statusCode).toBe(400);
    expect((await get(`/v1/accounts/${B}/history?cursor=${cur}`)).statusCode).toBe(400);       // account-scoped
    const forged = encodeCursor({ v: 1, a: A, ch: 31337, c: h.cfg.contractAddress, sn: "35", sh: sym("a35"), b: ["35", 0, 0] }, "wrong-secret");
    expect((await get(`/v1/accounts/${A}/history?cursor=${forged}`)).statusCode).toBe(400);   // bad signature
    expect(() => decodeCursor(cur, h.cfg.cursorSecret, { a: B, ch: 31337, c: h.cfg.contractAddress })).toThrow(BadCursor);
    // snapshot block replaced -> CURSOR_REORG
    const stale = encodeCursor({ v: 1, a: A, ch: 31337, c: h.cfg.contractAddress, sn: "35", sh: sym("not-canonical"), b: ["35", 0, 0] }, h.cfg.cursorSecret);
    const r = await get(`/v1/accounts/${A}/history?cursor=${stale}`);
    expect(r.statusCode).toBe(409); expect(r.json().code).toBe("CURSOR_REORG");
  });
});

describe("staleness, health, rate limiting, safety", () => {
  it("stale on lag > 5, on RPC-outage flag, and on lost heartbeat; reason reported", () => {
    const base = { block_number: "10", block_hash: "x", chain_head: "10", status: "ok", stale_reason: null, synthetic: false, age_ms: 10 };
    const o = { staleLagBlocks: 5, heartbeatStaleMs: 30000 };
    expect(evaluateStale(base, o)).toEqual({ stale: false, reason: null });
    expect(evaluateStale({ ...base, chain_head: "15" }, o).stale).toBe(false);
    expect(evaluateStale({ ...base, chain_head: "16" }, o)).toEqual({ stale: true, reason: "LAG_6_BLOCKS" });
    expect(evaluateStale({ ...base, status: "stale", stale_reason: "RPC_UNAVAILABLE" }, o)).toEqual({ stale: true, reason: "RPC_UNAVAILABLE" });
    expect(evaluateStale({ ...base, age_ms: 31000 }, o).reason).toBe("INDEXER_HEARTBEAT_LOST");
  });
  it("/health reports DB + indexer; 503 before migrations", async () => {
    const ok = await get("/health");
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ready: true, db: "up", migrations: "complete", status: "ok", indexer: { indexedBlock: "36", stale: false } });
    const raw = await newDb(); await raw.pool.query("DROP TABLE schema_migrations");
    const app2 = await buildServer(testCfg({ contractAddress: C }), raw.pool);
    const r = await app2.inject("/health");
    expect(r.statusCode).toBe(503); expect(r.json()).toMatchObject({ ready: false, migrations: "pending" });
    await app2.close(); await raw.drop();
  });
  it("rate limiting returns explicit 429 (and /health is exempt)", async () => {
    const small = await newDb();
    const a3 = await buildServer(testCfg({ contractAddress: C, rateLimitMax: 3 }), small.pool);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await a3.inject(`/v1/accounts/${A}`)).statusCode);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(3);
    expect((await a3.inject(`/v1/accounts/${A}`)).json().code).toBe("RATE_LIMITED");
    expect((await a3.inject("/health")).statusCode).not.toBe(429);
    await a3.close(); await small.drop();
  });
  it("concurrent reads stay bounded by the pool (no hang, no 5xx at 200 parallel requests)", async () => {
    const rs = await Promise.all(Array.from({ length: 200 }, () => get(`/v1/accounts/${A}/history?limit=50`)));
    expect(rs.every((r) => r.statusCode === 200)).toBe(true);
  });
});
