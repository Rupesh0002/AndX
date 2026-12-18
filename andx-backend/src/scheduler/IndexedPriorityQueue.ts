/**
 * Indexed binary min-heap, written from scratch (no packaged heap/PQ).
 *
 * Entry order: ascending (dueMs, priority, id), id compared by ASCII code units.
 *
 * Storage:  heap[]  - array-backed complete binary tree of Node objects
 *           pos     - Map<id, index in heap>   (the "index map")
 *
 * INVARIANTS (checked by checkInvariants() in tests after every mutation):
 *   H1 heap order : for every i>0, !less(heap[i], heap[parent(i)])
 *   H2 index map  : pos.get(heap[i].id) === i  for every i, and pos.size === heap.length
 *   H3 uniqueness : an id appears at most once (follows from H2)
 *
 * COMPLEXITY (n = live entries, k = entries returned):
 *   upsert  O(log n)  one Map lookup + one sift (up OR down) of height <= log2 n
 *   cancel  O(log n)  swap with last, pop, one sift
 *   peek    O(1)
 *   popDue  O(1) when nothing is due; O(k log n) otherwise
 *   size    O(1)
 * MEMORY: O(n). Removal is eager (no tombstones), so repeated updates of the same
 * id never grow the structure.
 */

export interface Entry {
  readonly id: string;
  readonly dueMs: number;
  readonly priority: number;
}
export type InvalidInput = { error: "INVALID_INPUT" };

const ID_RE = /^[A-Za-z0-9:_-]{1,80}$/;
const MAX_MS = Number.MAX_SAFE_INTEGER; // 9007199254740991

interface Node {
  id: string;
  dueMs: number;
  priority: number;
}

function isMs(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_MS;
}
function validEntry(e: unknown): e is Entry {
  if (typeof e !== "object" || e === null) return false;
  const x = e as Record<string, unknown>;
  return (
    typeof x.id === "string" &&
    ID_RE.test(x.id) &&
    isMs(x.dueMs) &&
    typeof x.priority === "number" &&
    Number.isInteger(x.priority) &&
    x.priority >= 0 &&
    x.priority <= 9
  );
}

/** Strict ordering on (dueMs, priority, id). ASCII id: JS `<` compares UTF-16 code units == ASCII here. */
function less(a: Node, b: Node): boolean {
  if (a.dueMs !== b.dueMs) return a.dueMs < b.dueMs;
  if (a.priority !== b.priority) return a.priority < b.priority;
  return a.id < b.id;
}

function snapshot(n: Node): Entry {
  // Fresh frozen copy: callers can never mutate heap-owned nodes.
  return Object.freeze({ id: n.id, dueMs: n.dueMs, priority: n.priority });
}

export class IndexedPriorityQueue {
  private readonly heap: Node[] = [];
  private readonly pos = new Map<string, number>();

  size(): number {
    return this.heap.length;
  }

  peek(): Entry | null {
    const top = this.heap[0];
    return top ? snapshot(top) : null;
  }

  has(id: string): boolean {
    return this.pos.has(id);
  }

  /** Insert or fully replace scheduling fields of `entry.id` (earlier OR later). */
  upsert(entry: Entry): null | InvalidInput {
    if (!validEntry(entry)) return { error: "INVALID_INPUT" };
    const i = this.pos.get(entry.id);
    if (i === undefined) {
      const node: Node = { id: entry.id, dueMs: entry.dueMs, priority: entry.priority };
      this.heap.push(node);
      const idx = this.heap.length - 1;
      this.pos.set(node.id, idx);
      this.siftUp(idx);
    } else {
      const node = this.heap[i]!;
      node.dueMs = entry.dueMs;
      node.priority = entry.priority;
      // Key may have decreased OR increased: sift both ways. Exactly one can move it.
      const j = this.siftUp(i);
      if (j === i) this.siftDown(i);
    }
    return null;
  }

  cancel(id: string): boolean | InvalidInput {
    if (typeof id !== "string" || !ID_RE.test(id)) return { error: "INVALID_INPUT" };
    const i = this.pos.get(id);
    if (i === undefined) return false;
    this.removeAt(i);
    return true;
  }

  popDue(nowMs: number, limit: number): Entry[] | InvalidInput {
    if (!isMs(nowMs) || !Number.isInteger(limit) || limit < 0 || limit > 1000) {
      return { error: "INVALID_INPUT" };
    }
    const out: Entry[] = [];
    while (out.length < limit) {
      const top = this.heap[0];
      if (!top || top.dueMs > nowMs) break; // inclusive boundary: dueMs <= nowMs pops
      out.push(snapshot(top));
      this.removeAt(0);
    }
    return out;
  }

  /** Test hook: verifies H1 and H2. Throws with a description on violation. */
  checkInvariants(): void {
    const h = this.heap;
    if (this.pos.size !== h.length) throw new Error(`H2: pos.size ${this.pos.size} != heap.length ${h.length}`);
    for (let i = 0; i < h.length; i++) {
      const n = h[i]!;
      if (this.pos.get(n.id) !== i) throw new Error(`H2: pos[${n.id}]=${this.pos.get(n.id)} but node is at ${i}`);
      if (i > 0 && less(n, h[(i - 1) >> 1]!)) throw new Error(`H1: heap[${i}] < its parent`);
    }
  }

  // --------------------------------------------------------------- internals
  private removeAt(i: number): void {
    const last = this.heap.length - 1;
    const removed = this.heap[i]!;
    this.pos.delete(removed.id);
    if (i === last) {
      this.heap.pop();
      return;
    }
    const moved = this.heap.pop()!; // last node fills the hole
    this.heap[i] = moved;
    this.pos.set(moved.id, i); // <-- index update for the moved node (see REPORT Q4)
    const j = this.siftUp(i);
    if (j === i) this.siftDown(i);
  }

  /** Returns final index. Every swap updates BOTH nodes' index entries. */
  private siftUp(i: number): number {
    const h = this.heap;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(h[i]!, h[p]!)) break;
      this.swap(i, p);
      i = p;
    }
    return i;
  }

  private siftDown(i: number): number {
    const h = this.heap;
    const n = h.length;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < n && less(h[l]!, h[m]!)) m = l;
      if (r < n && less(h[r]!, h[m]!)) m = r;
      if (m === i) return i;
      this.swap(i, m);
      i = m;
    }
  }

  private swap(i: number, j: number): void {
    const h = this.heap;
    const a = h[i]!;
    const b = h[j]!;
    h[i] = b;
    h[j] = a;
    this.pos.set(b.id, i);
    this.pos.set(a.id, j);
  }
}
