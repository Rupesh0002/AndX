#!/usr/bin/env bash
# Feeds fixtures/scheduler.json through the real JSON-lines executable and compares every output line.
set -euo pipefail
cd "$(dirname "$0")/.."
node -e 'const fx=require("./fixtures/scheduler.json");console.log(fx.map(c=>JSON.stringify(c.input)).join("\n"));' | npx --no-install tsx src/dsa/adapter.ts > /tmp/dsa.out
node -e '
const fx=require("./fixtures/scheduler.json");
const out=require("fs").readFileSync("/tmp/dsa.out","utf8").trim().split("\n").map(JSON.parse);
if(out.length!==fx.length){console.error("line count",out.length,fx.length);process.exit(1)}
fx.forEach((c,i)=>{ if(JSON.stringify(out[i])!==JSON.stringify(c.expected)){console.error("MISMATCH",i,c.input,out[i],c.expected);process.exit(1)} });
console.log("dsa fixture: "+fx.length+" lines match");'
