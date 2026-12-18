import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import { FakeChain, addr, drain, harness, projection, sym, type Harness } from "../helpers.js";
import { getHistory } from "../../src/api/queries.js";

const fx = JSON.parse(fs.readFileSync(new URL("../../fixtures/reorg.json", import.meta.url), "utf8"));
const CONTRACT = addr(0xc0ffee);
const A = addr(0xa11ce), B = addr(0xb0b);
const who: Record<string, string> = { alice: A, bob: B };
const S = { alice: A, bob: B };
let h: Harness;
afterAll(async () => { await h?.db.drop(); });

function loadBranch(chain: FakeChain, branch: any[]) {
  for (const e of branch) {
    chain.addBlock(e.height, sym(e.hash), sym(e.parent));
    if (e.kind === "deposit") chain.dep(e.height, sym(e.hash), sym(e.tx), who[e.owner]!, BigInt(e.amount));
    else chain.wd(e.height, sym(e.hash), sym(e.tx), who[e.owner]!, who[e.recipient]!, BigInt(e.amount), BigInt(e.nonce));
  }
}
const stateOf = async () => projection(h.db, [A, B]);
const expectState = (s: any, exp: any) => {
  expect(s.balances).toEqual({ [A]: exp.balances.alice, [B]: exp.balances.bob });
  expect(s.nonces).toEqual({ [A]: exp.nonces.alice, [B]: exp.nonces.bob });
  expect(s.liability).toBe(exp.liability);
};

describe("fixtures/reorg.json against the real DB reducer", () => {
  it("branch A, short reorg to branch B, replay, cursor invalidation", async () => {
    const chain = new FakeChain();
    chain.addBlock(10, sym("h10"), sym("h9"));
    h = await harness(chain, CONTRACT);
    await h.indexer.start(10n);
    loadBranch(chain, fx.branchA);

    expect((await drain(h.indexer)).kind).toBe("idle");
    expectState(await stateOf(), fx.expectedA);

    // first history page of alice pins snapshot h13a
    const stale = { staleLagBlocks: 5, heartbeatStaleMs: 1e9 };
    const page1 = await getHistory(h.db.pool, 31337, CONTRACT, A, 1, null, stale);
    expect(page1.ok && page1.snapshot.hash).toBe(sym("h13a"));

    // chain switches to branch B (replace after block 11)
    chain.truncateAbove(fx.replaceAfter);
    loadBranch(chain, fx.branchB);
    const r = await h.indexer.tick();
    expect(r).toMatchObject({ kind: "rolled_back", to: 11n });
    expect((await drain(h.indexer)).kind).toBe("idle");
    expectState(await stateOf(), fx.expectedB);

    // t2 canonical exactly once (in h13b), t3 orphaned, canonical event count per fixture
    const ev = await h.db.pool.query(`SELECT transaction_hash, block_hash FROM events ORDER BY block_number`);
    expect(ev.rowCount).toBe(fx.expectedB.canonicalEventCount);
    expect(ev.rows.filter((x) => x.transaction_hash === sym("t2"))).toHaveLength(1);
    expect(ev.rows.find((x) => x.transaction_hash === sym("t2"))!.block_hash).toBe(sym("h13b"));
    expect(ev.rows.find((x) => x.transaction_hash === sym("t3"))).toBeUndefined();

    // "Replay branch B twice: unchanged"
    const before = await stateOf();
    await h.db.pool.query(`UPDATE checkpoint SET block_number=11, block_hash=$1`, [sym("h11")]); // force a re-scan of 12..13
    // (re-scanning without removing rows == duplicate delivery of already-stored events)
    expect((await drain(h.indexer)).kind).toBe("idle");
    expect(await stateOf()).toMatchObject({ balances: before.balances, nonces: before.nonces });
    // checkpoint moved back only to re-scan; replaying must have re-advanced it to 13b without changing money state
    expect((await stateOf()).cp.block_hash).toBe(sym("h13b"));

    // cursor pinned at h13a is no longer canonical
    const cur = await getHistory(h.db.pool, 31337, CONTRACT, A, 1, { snapshot: { number: "13", hash: sym("h13a") }, boundary: ["13", 0, 0] }, stale);
    expect(cur).toEqual({ ok: false, reason: "CURSOR_REORG" });
  });
});
