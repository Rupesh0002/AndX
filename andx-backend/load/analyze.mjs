// Breaks raw k6 JSON output down by endpoint x phase (aggregate ramp percentiles alone are inadequate).
//   node load/analyze.mjs evidence/load/baseline.raw.json.gz   -> evidence/load/baseline.by-endpoint.json
import fs from "node:fs"; import zlib from "node:zlib"; import readline from "node:readline";
const file = process.argv[2]; if (!file) { console.error("usage: analyze.mjs <raw.json[.gz]>"); process.exit(2); }
const input = file.endsWith(".gz") ? fs.createReadStream(file).pipe(zlib.createGunzip()) : fs.createReadStream(file);
const groups = new Map(); const status = new Map(); let first = Infinity, last = 0;
const pct = (a, p) => a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)];
for await (const line of readline.createInterface({ input })) {
  if (!line.includes('"Point"')) continue;
  const o = JSON.parse(line); const t = Date.parse(o.data.time);
  if (o.metric === "http_req_duration") {
    const k = `${o.data.tags.endpoint ?? "?"}|${o.data.tags.phase ?? "?"}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(o.data.value);
    first = Math.min(first, t); last = Math.max(last, t);
  }
  if (o.metric === "http_reqs") { const k = `${o.data.tags.endpoint}|${o.data.tags.phase}|${o.data.tags.status}`; status.set(k, (status.get(k) ?? 0) + 1); }
}
const rows = [...groups].map(([k, v]) => { v.sort((a, b) => a - b); const [endpoint, phase] = k.split("|");
  return { endpoint, phase, requests: v.length, p50_ms: +pct(v, 50).toFixed(2), p95_ms: +pct(v, 95).toFixed(2), p99_ms: +pct(v, 99).toFixed(2), max_ms: +v[v.length - 1].toFixed(2) }; })
  .sort((a, b) => (a.phase + a.endpoint).localeCompare(b.phase + b.endpoint));
const out = { source: file, runDurationS: +((last - first) / 1000).toFixed(1), byEndpointAndPhase: rows, statusCounts: Object.fromEntries(status) };
const dest = file.replace(/\.raw\.json(\.gz)?$/, ".by-endpoint.json"); fs.writeFileSync(dest, JSON.stringify(out, null, 2));
console.table(rows);
