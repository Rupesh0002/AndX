/** JSON-lines adapter for `make dsa`: one op per stdin line -> exactly one JSON line on stdout. */
import { createInterface } from "node:readline";
import { IndexedPriorityQueue, type Entry } from "../scheduler/IndexedPriorityQueue.js";

const INVALID = { error: "INVALID_INPUT" } as const;

export function execute(q: IndexedPriorityQueue, op: unknown): unknown {
  if (typeof op !== "object" || op === null) return INVALID;
  const o = op as Record<string, unknown>;
  switch (o.op) {
    case "upsert":
      return q.upsert(o.entry as Entry);
    case "cancel":
      return q.cancel(o.id as string);
    case "peek":
      return q.peek();
    case "popDue":
      return q.popDue(o.nowMs as number, o.limit as number);
    case "size":
      return q.size();
    default:
      return INVALID;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const q = new IndexedPriorityQueue();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim() === "") return;
    let out: unknown;
    try {
      out = execute(q, JSON.parse(line));
    } catch (e) {
      process.stderr.write(`bad input line: ${(e as Error).message}\n`);
      out = INVALID;
    }
    process.stdout.write(JSON.stringify(out) + "\n");
  });
}
