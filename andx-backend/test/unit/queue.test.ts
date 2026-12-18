import { describe, it, expect } from "vitest";
import { IndexedPriorityQueue, type Entry } from "../../src/scheduler/IndexedPriorityQueue.js";
import { execute } from "../../src/dsa/adapter.js";
import fs from "node:fs";

const e = (id: string, dueMs: number, priority = 0): Entry => ({ id, dueMs, priority });

describe("IndexedPriorityQueue", () => {
  it("fixture scheduler.json", () => {
    const fx = JSON.parse(fs.readFileSync(new URL("../../fixtures/scheduler.json", import.meta.url), "utf8"));
    const q = new IndexedPriorityQueue();
    for (const c of fx) expect(execute(q, c.input), JSON.stringify(c.input)).toEqual(c.expected);
  });

  it("orders by (dueMs, priority, id)", () => {
    const q = new IndexedPriorityQueue();
    q.upsert(e("b", 5, 1)); q.upsert(e("a", 5, 1)); q.upsert(e("z", 5, 0)); q.upsert(e("c", 4, 9));
    expect(q.popDue(10, 10)).toEqual([e("c", 4, 9), e("z", 5, 0), e("a", 5, 1), e("b", 5, 1)]);
  });

  it("ASCII lexical id order (uppercase < lowercase, digits < letters)", () => {
    const q = new IndexedPriorityQueue();
    ["b", "B", "1", "a", "_", "-", ":"].forEach((id) => q.upsert(e(id, 0)));
    expect((q.popDue(0, 10) as Entry[]).map((x) => x.id)).toEqual(["-", "1", ":", "B", "_", "a", "b"]);
  });

  it("moves earlier and later (both sift directions) and keeps invariants", () => {
    const q = new IndexedPriorityQueue();
    for (let i = 0; i < 50; i++) q.upsert(e("n" + i, 100 + i));
    q.upsert(e("n30", 1)); q.checkInvariants();          // earlier -> sift up
    expect(q.peek()!.id).toBe("n30");
    q.upsert(e("n30", 10_000)); q.checkInvariants();     // later -> sift down
    expect(q.peek()!.id).toBe("n0");
    q.upsert(e("n5", 105, 9)); q.checkInvariants();      // priority only
    q.upsert(e("n5", 105, 0)); q.checkInvariants();
    expect(q.size()).toBe(50);
  });

  it("cancel root / middle / last, reinsert, missing", () => {
    const q = new IndexedPriorityQueue();
    for (let i = 0; i < 15; i++) q.upsert(e("k" + i, i));
    expect(q.cancel("k0")).toBe(true); q.checkInvariants();   // root
    expect(q.cancel("k7")).toBe(true); q.checkInvariants();   // middle
    expect(q.cancel("k14")).toBe(true); q.checkInvariants();  // last
    expect(q.cancel("k14")).toBe(false);
    expect(q.cancel("nope")).toBe(false);
    q.upsert(e("k7", 3)); q.checkInvariants();
    expect(q.size()).toBe(13);
  });

  it("popDue: inclusive boundary, limit, zero limit, empty", () => {
    const q = new IndexedPriorityQueue();
    expect(q.popDue(100, 5)).toEqual([]);
    expect(q.peek()).toBeNull();
    q.upsert(e("a", 10)); q.upsert(e("b", 10)); q.upsert(e("c", 11));
    expect(q.popDue(9, 5)).toEqual([]);
    expect(q.popDue(10, 0)).toEqual([]);
    expect(q.popDue(10, 1)).toEqual([e("a", 10)]);
    expect(q.popDue(10, 5)).toEqual([e("b", 10)]);
    expect(q.size()).toBe(1);
  });

  it("rejects invalid input and leaves state unchanged", () => {
    const q = new IndexedPriorityQueue();
    q.upsert(e("ok", 5));
    const bad: unknown[] = [
      { id: "", dueMs: 1, priority: 0 }, { id: "a b", dueMs: 1, priority: 0 }, { id: "x".repeat(81), dueMs: 1, priority: 0 },
      { id: "é", dueMs: 1, priority: 0 }, { id: "x", dueMs: -1, priority: 0 }, { id: "x", dueMs: 1.5, priority: 0 },
      { id: "x", dueMs: 2 ** 53, priority: 0 }, { id: "x", dueMs: 1, priority: 10 }, { id: "x", dueMs: 1, priority: -1 },
      { id: "x", dueMs: 1, priority: 0.5 }, { id: "x", dueMs: "1", priority: 0 }, null, 5,
    ];
    for (const b of bad) expect(q.upsert(b as Entry)).toEqual({ error: "INVALID_INPUT" });
    expect(q.popDue(-1, 1)).toEqual({ error: "INVALID_INPUT" });
    expect(q.popDue(1, 1001)).toEqual({ error: "INVALID_INPUT" });
    expect(q.popDue(1, -1)).toEqual({ error: "INVALID_INPUT" });
    expect(q.popDue(1, 1.5)).toEqual({ error: "INVALID_INPUT" });
    expect(q.cancel("bad id")).toEqual({ error: "INVALID_INPUT" });
    expect(q.size()).toBe(1);
    expect(q.peek()).toEqual(e("ok", 5));
    expect(q.upsert(e("max", Number.MAX_SAFE_INTEGER, 9))).toBeNull();
  });

  it("returned entries are immutable copies", () => {
    const q = new IndexedPriorityQueue();
    q.upsert(e("a", 5));
    const p = q.peek()! as { dueMs: number };
    expect(() => { "use strict"; p.dueMs = 0; }).toThrow();
    expect(q.peek()!.dueMs).toBe(5);
  });

  it("repeated upsert of one id keeps size 1", () => {
    const q = new IndexedPriorityQueue();
    for (let i = 0; i < 1000; i++) q.upsert(e("same", i % 7, i % 10));
    expect(q.size()).toBe(1); q.checkInvariants();
  });

  it("10,000 seeded random ops agree with a simple independent model", () => {
    for (const seed of [1, 42, 20261203]) {
      let s = seed >>> 0;
      const rnd = (n: number) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s % n; };
      const q = new IndexedPriorityQueue();
      const model = new Map<string, Entry>();
      const cmp = (a: Entry, b: Entry) => a.dueMs - b.dueMs || a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      for (let step = 0; step < 10_000; step++) {
        const r = rnd(100);
        if (r < 45) {
          const en = e("id" + rnd(60), rnd(200), rnd(10));
          q.upsert(en); model.set(en.id, en);
        } else if (r < 65) {
          const id = "id" + rnd(60);
          expect(q.cancel(id)).toBe(model.delete(id));
        } else if (r < 85) {
          const now = rnd(220), lim = rnd(6);
          const want = [...model.values()].filter((x) => x.dueMs <= now).sort(cmp).slice(0, lim);
          want.forEach((w) => model.delete(w.id));
          expect(q.popDue(now, lim)).toEqual(want);
        } else {
          const want = [...model.values()].sort(cmp)[0] ?? null;
          expect(q.peek()).toEqual(want);
        }
        expect(q.size()).toBe(model.size);
        q.checkInvariants();
      }
    }
  });

  it("churn: updating the same 10 ids never grows the structure", () => {
    const q = new IndexedPriorityQueue();
    for (let i = 0; i < 200_000; i++) q.upsert(e("c" + (i % 10), i, i % 10));
    expect(q.size()).toBe(10);
    q.checkInvariants();
  });

  it("negative control: forgetting to update the moved node's index breaks cancel()", () => {
    // Re-implements removeAt WITHOUT `pos.set(moved.id, i)` to show the failure mode.
    class Broken extends IndexedPriorityQueue {
      removeBroken(id: string) {
        const self = this as unknown as { heap: { id: string }[]; pos: Map<string, number>; siftUp(i: number): number; siftDown(i: number): number };
        const i = self.pos.get(id)!;
        self.pos.delete(id);
        const moved = self.heap.pop()!;
        if (i < self.heap.length) { self.heap[i] = moved as never; /* BUG: pos not updated */ const j = self.siftUp(i); if (j === i) self.siftDown(i); }
      }
    }
    const q = new Broken();
    for (let i = 0; i < 8; i++) q.upsert(e("n" + i, i));
    q.removeBroken("n6");
    expect(() => q.checkInvariants()).toThrow(/H2/);
  });
});
