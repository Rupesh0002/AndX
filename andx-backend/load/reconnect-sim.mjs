// Reconnect-burst model (seeded discrete-event simulation; MODELLED, not measured against the real API).
// 1000 clients lose the service at t=0 and start reconnecting immediately; the service is DOWN until `outageMs`
// and then admits at most `capacityPerSec` requests per second (excess is rejected like 429/503).
//   fixed            : retry every 100 ms, no jitter                    -> retry storm + thundering herd on recovery
//   backoff          : bounded exponential backoff (250 ms x2, cap 8 s) + full jitter, one in-flight loop per client
//   backoff-unguarded: same backoff, but a connectivity callback AND a timer each start a loop (no single-flight guard)
//                      -> loops multiply: this is why a client must own exactly ONE retry loop
//   node load/reconnect-sim.mjs   -> evidence/load/reconnect-sim.json
import fs from "node:fs";

export function simulate({ clients = 1000, outageMs = 5_000, capacityPerSec = 300, horizonMs = 120_000, seed = 7, strategy, triggersPerClient = 1 }) {
  let s = seed >>> 0; const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
  const heap = []; const pushEv = (t, c) => { heap.push([t, c]); heap.sort((a, b) => a[0] - b[0]); };
  const connected = new Set(); const fails = new Array(clients).fill(0);
  const loops = strategy === "backoff" ? 1 : triggersPerClient; // single-flight guard collapses duplicate triggers
  for (let c = 0; c < clients; c++) for (let k = 0; k < loops; k++) pushEv(rnd() * 50, c);
  const perSec = new Map(), servedSec = new Map(), budget = new Map();
  let total = 0, served = 0, rejected = 0, lastConnect = 0, activeLoops = clients * loops;
  while (heap.length) {
    const [t, c] = heap.shift();
    if (t > horizonMs) break;
    if (connected.has(c)) continue; // loop for an already-connected client ends
    total++; const sec = Math.floor(t / 1000); perSec.set(sec, (perSec.get(sec) ?? 0) + 1);
    const used = budget.get(sec) ?? 0;
    if (t >= outageMs && used < capacityPerSec) { budget.set(sec, used + 1); servedSec.set(sec, (servedSec.get(sec) ?? 0) + 1); connected.add(c); served++; lastConnect = Math.max(lastConnect, t); continue; }
    rejected++; fails[c]++;
    const delay = strategy === "fixed" ? 100 : rnd() * Math.min(8000, 250 * 2 ** Math.min(fails[c], 10));
    pushEv(t + delay, c);
  }
  const secs = [...perSec.keys()].sort((a, b) => a - b);
  const series = secs.map((x) => ({ sec: x, requests: perSec.get(x), served: servedSec.get(x) ?? 0 }));
  return { strategy, clients, triggersPerClient, concurrentLoopsAtStart: activeLoops, totalRequests: total, served, rejected, requestsPerClient: +(total / clients).toFixed(1),
    peakRequestsPerSec: Math.max(...series.map((x) => x.requests)), allConnected: connected.size === clients, lastConnectMs: Math.round(lastConnect), series };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const runs = [
    simulate({ strategy: "fixed" }),
    simulate({ strategy: "backoff" }),
    simulate({ strategy: "backoff-unguarded", triggersPerClient: 2 }),
    simulate({ strategy: "fixed", triggersPerClient: 2 }),
    simulate({ strategy: "fixed", clients: 100 }),
    simulate({ strategy: "backoff", clients: 100 }),
  ];
  fs.mkdirSync("evidence/load", { recursive: true });
  fs.writeFileSync("evidence/load/reconnect-sim.json", JSON.stringify({ model: "discrete-event, seeded; MODELLED (NOT a measurement of the real API)", params: { outageMs: 5000, capacityPerSec: 300, seed: 7 }, runs }, null, 1));
  for (const r of runs) console.log(`${r.strategy.padEnd(18)} clients=${String(r.clients).padEnd(5)} loops/client=${r.triggersPerClient} total=${String(r.totalRequests).padEnd(7)} perClient=${String(r.requestsPerClient).padEnd(7)} peak/s=${String(r.peakRequestsPerSec).padEnd(6)} rejected=${String(r.rejected).padEnd(7)} allConnected=${r.allConnected} lastConnect=${r.lastConnectMs}ms`);
}
