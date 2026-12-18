import { describe, it, expect } from "vitest";
import { formatWei, parseEtherStrict } from "../src/lib/money";
import { flowReducer, classifyError, CONFIRMATIONS, type Flow } from "../src/lib/withdrawFlow";
import { ApiError, createApi } from "../src/lib/api";

const H = ("0x" + "ab".repeat(32)) as `0x${string}`;
const run = (f: Flow, ...as: Parameters<typeof flowReducer>[1][]) => as.reduce(flowReducer, f);
const toPending = () => run({ s: "idle" }, { t: "review", epoch: 1, recipient: "0xr", amountWei: 5n }, { t: "sign", epoch: 1 }, { t: "signed", epoch: 1, nonce: 0n, deadline: 9n, signature: "0x01" }, { t: "submit", epoch: 1 }, { t: "sent", epoch: 1, hash: H });

describe("money", () => {
  it("exact above 2^53", () => {
    const v = "9007199254740993000000000000"; // 9.007e9 ETH-ish in wei, > 2^53
    expect(formatWei(v, 18)).toBe("9007199254.740993");
    expect(parseEtherStrict("9007199254.740993")).toBe(BigInt(v));
    expect(formatWei((2n ** 53n + 1n).toString(), 18)).toBe("0.009007199254740993");
  });
  it("strict parsing", () => {
    for (const bad of ["", "abc", "-1", "1e3", "1.1234567890123456789", "1,5", "0x10", " ", "1.", "1 2"]) expect(parseEtherStrict(bad), bad).toBeNull();
    expect(parseEtherStrict("0.5")).toBe(5n * 10n ** 17n); expect(parseEtherStrict(".5")).toBe(5n * 10n ** 17n); expect(parseEtherStrict("0")).toBe(0n);
  });
  it("never displays a non-zero balance as 0", () => { expect(formatWei(1n, 6)).toBe("0.000001"); expect(formatWei(0n)).toBe("0"); });
});

describe("withdrawal flow", () => {
  it("happy path: tx hash is NOT success; included -> reconciled only via indexer -> settled with confirmations", () => {
    let f = toPending(); expect(f.s).toBe("pending");
    f = run(f, { t: "receipt", epoch: 1, status: "success", blockNumber: 10n, blockHash: H }); expect(f.s).toBe("included");
    f = run(f, { t: "indexed", epoch: 1, indexedBlock: 9, txInHistory: null, head: 10 }); expect(f.s).toBe("included"); // indexer behind: unchanged
    f = run(f, { t: "indexed", epoch: 1, indexedBlock: 10, txInHistory: { blockHash: H }, head: 10 }); expect(f.s).toBe("reconciled");
    f = run(f, { t: "indexed", epoch: 1, indexedBlock: 11, txInHistory: { blockHash: H }, head: 10 + CONFIRMATIONS - 1 }); expect(f.s).toBe("settled");
  });
  it("reverted receipt is a failure, never success", () => {
    const f = run(toPending(), { t: "receipt", epoch: 1, status: "reverted", blockNumber: 10n, blockHash: H });
    expect(f.s).toBe("reverted");
    expect(run(f, { t: "indexed", epoch: 1, indexedBlock: 99, txInHistory: { blockHash: H }, head: 99 }).s).toBe("reverted");
  });
  it("a different blockHash for the same tx, or the tx missing once the indexer passed it, is a reorg", () => {
    const inc = run(toPending(), { t: "receipt", epoch: 1, status: "success", blockNumber: 10n, blockHash: H });
    expect(run(inc, { t: "indexed", epoch: 1, indexedBlock: 12, txInHistory: null, head: 12 }).s).toBe("reorged");
    expect(run(inc, { t: "indexed", epoch: 1, indexedBlock: 12, txInHistory: { blockHash: ("0x" + "cd".repeat(32)) }, head: 12 }).s).toBe("reorged");
  });
  it("account/chain change: a late async result from the OLD epoch cannot advance anything", () => {
    const f = toPending();
    const afterChange = run(f, { t: "reset" });                                    // UI reset on epoch bump
    expect(afterChange).toEqual({ s: "idle" });
    expect(run(afterChange, { t: "receipt", epoch: 1, status: "success", blockNumber: 1n, blockHash: H })).toEqual({ s: "idle" });
    // even without the reset, a wrong-epoch action is ignored
    expect(run(f, { t: "receipt", epoch: 2, status: "success", blockNumber: 1n, blockHash: H })).toBe(f);
    expect(run(f, { t: "fail", epoch: 0, message: "x" })).toBe(f);
  });
  it("rejected signature returns to a retryable state; out-of-order actions are no-ops", () => {
    const r = run({ s: "idle" }, { t: "review", epoch: 3, recipient: "0xr", amountWei: 1n }, { t: "sign", epoch: 3 }, { t: "rejected", epoch: 3, message: "no" });
    expect(r.s).toBe("rejected");
    expect(run({ s: "idle" }, { t: "submit", epoch: 1 }).s).toBe("idle");
    expect(run({ s: "reviewing", epoch: 1, recipient: "x", amountWei: 1n }, { t: "submit", epoch: 1 }).s).toBe("reviewing");
  });
  it("error classification", () => {
    expect(classifyError({ code: 4001, message: "User rejected the request." }).kind).toBe("rejected");
    expect(classifyError(new Error("insufficient funds for gas * price + value")).kind).toBe("insufficient_funds");
    expect(classifyError({ shortMessage: "x".repeat(500) }).message.length).toBeLessThanOrEqual(200);
  });
});

describe("api client", () => {
  const mk = (responses: Array<{ status: number; body: unknown }>) => {
    const calls: string[] = [];
    const f = (async (url: string) => { calls.push(url); const r = responses.shift()!; return new Response(JSON.stringify(r.body), { status: r.status }); }) as unknown as typeof fetch;
    return { api: createApi("http://x", f), calls };
  };
  it("CURSOR_REORG restarts pagination from page 1 instead of mixing branches", async () => {
    const page = (items: string[], next: string | null) => ({ status: 200, body: { items: items.map((id) => ({ id })), nextCursor: next, indexedBlock: 1, indexedHash: "h", stale: false } });
    const { api, calls } = mk([page(["a"], "c1"), { status: 409, body: { code: "CURSOR_REORG" } }, page(["x"], "c2"), page(["y"], null)]);
    const r = await api.history("0xabc", 2, 1);
    expect(r.items.map((i) => i.id)).toEqual(["x", "y"]); expect(r.restarted).toBe(1);
    expect(calls[2]).not.toContain("cursor=");
  });
  it("surfaces API errors with their code", async () => {
    const { api } = mk([{ status: 429, body: { code: "RATE_LIMITED", message: "slow down" } }]);
    await expect(api.account("0xabc")).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect(new ApiError(1, "c", "m")).toBeInstanceOf(Error);
  });
});
