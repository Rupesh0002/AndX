// 1 Hz resource sampler: CPU% (delta of /proc/<pid>/stat utime+stime per second; 100 = one core) and RSS per process name.
// Host-level (this machine runs generator, API and database together -> saturation attribution needs all three). In Docker use `docker stats`.
import fs from "node:fs";
const NAMES = new Set(["k6", "node", "postgres", "anvil"]); const HZ = 100; const prev = new Map();
const snap = () => { const m = new Map();
  for (const pid of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try { const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); const comm = st.slice(st.indexOf("(") + 1, st.lastIndexOf(")")); if (!NAMES.has(comm)) continue;
      const f = st.slice(st.lastIndexOf(")") + 2).split(" "); const ticks = +f[11] + +f[12]; const rss = +f[21] * 4; m.set(pid, { comm, ticks, rss }); } catch {} }
  return m; };
console.log("t,proc,cpu_pct,rss_kb");
let last = snap(), lt = Date.now();
setInterval(() => { const cur = snap(), now = Date.now(), dt = (now - lt) / 1000; const agg = {};
  for (const [pid, c] of cur) { const p = last.get(pid); const d = p ? c.ticks - p.ticks : 0; const a = (agg[c.comm] ??= { cpu: 0, rss: 0 }); a.cpu += (d / HZ / dt) * 100; a.rss += c.rss; }
  for (const [n, a] of Object.entries(agg)) console.log(`${Math.floor(now / 1000)},${n},${a.cpu.toFixed(1)},${a.rss}`);
  last = cur; lt = now; }, 1000);
