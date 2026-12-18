// Aggregates invariant-action-counts.jsonl so an all-revert suite cannot look strong.
import fs from "node:fs";
const f = "evidence/contracts/invariant-action-counts.jsonl";
if (!fs.existsSync(f)) { console.error("no invariant counts file"); process.exit(1); }
const rows = fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
const out = { runsRecorded: rows.length, totals: Object.fromEntries(["depositsOk", "withdrawOk", "withdrawRejected", "callbackPayouts", "rejectedPayouts", "warps"].map((k) => [k, sum(k)])),
  runsWithAtLeastOneSuccessfulWithdrawal: rows.filter((r) => r.withdrawOk > 0).length };
fs.writeFileSync("evidence/contracts/invariant-summary.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out));
if (out.totals.withdrawOk === 0 || out.totals.depositsOk === 0) { console.error("FAIL: invariant suite performed no successful actions"); process.exit(1); }
