// Real-browser end-to-end: connect (TEST-ONLY demo wallet) -> deposit -> review -> sign EIP-712 -> submit from ANOTHER account
// -> receipt -> indexer reconciliation -> settled. Run: WEB_URL=http://127.0.0.1:4173 node e2e/flow.spec.mjs
import { chromium } from "playwright";
import fs from "node:fs";
const WEB = process.env.WEB_URL ?? "http://127.0.0.1:4173";
const OUT = process.env.E2E_OUT ?? "../evidence/e2e";
fs.mkdirSync(OUT, { recursive: true });
const log = [];
const step = (m) => { log.push(`${new Date().toISOString()} ${m}`); console.log(m); };
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 1100 }, deviceScaleFactor: 1 });
let failed = null;
try {
  await page.goto(`${WEB}/?demo=1`);
  await page.getByTestId("connect-demo").click();
  await page.getByTestId("account").waitFor();
  step("connected: " + (await page.getByTestId("account").textContent()) + " chain " + (await page.getByTestId("chain").textContent()));

  const before = await page.getByTestId("balance").textContent();
  await page.getByLabel("deposit amount").fill("1.5");
  await page.getByTestId("deposit-btn").click();
  await page.getByTestId("deposit-msg").filter({ hasText: "Included in block" }).waitFor({ timeout: 20000 });
  await page.getByTestId("balance").filter({ hasText: /^1\.5 ETH$|\b1\.5 ETH/ }).waitFor({ timeout: 20000 });
  step(`deposit reconciled: balance ${before} -> ${await page.getByTestId("balance").textContent()}`);

  // invalid input is blocked before any signing
  await page.getByLabel("recipient").fill("0x1234");
  await page.getByLabel("withdraw amount").fill("0.4");
  if (!(await page.getByTestId("review-btn").isDisabled())) throw new Error("review should be disabled for an invalid recipient");
  await page.getByLabel("recipient").fill("0x000000000000000000000000000000000000dEaD");
  await page.getByLabel("withdraw amount").fill("99");
  if (!(await page.getByTestId("review-btn").isDisabled())) throw new Error("review should be disabled for overdraft");
  step("invalid recipient and overdraft are blocked in the form");

  await page.getByLabel("withdraw amount").fill("0.4");
  await page.getByTestId("review-btn").click();
  step("review: recipient=" + (await page.getByTestId("review-recipient").textContent()) + " amount=" + (await page.getByTestId("review-amount").textContent()) + " fee=" + (await page.getByTestId("fee").textContent()));
  await page.getByTestId("sign-btn").click();
  await page.getByTestId("signed").waitFor();
  const opts = await page.getByLabel("submit as").locator("option").allTextContents();
  step("signed; submit options: " + opts.join(" | "));
  await page.getByLabel("submit as").selectOption({ index: 1 });   // a DIFFERENT account relays the signed withdrawal
  await page.screenshot({ path: `${OUT}/1-signed-relayer.png` });
  await page.getByTestId("submit-btn").click();
  await page.getByTestId("settled").waitFor({ timeout: 40000 });
  step("settled: " + (await page.getByTestId("settled").textContent()));
  await page.getByTestId("balance").filter({ hasText: /1\.1 ETH/ }).waitFor({ timeout: 10000 });
  step("final balance " + (await page.getByTestId("balance").textContent()));
  const rows = await page.locator("table tbody tr").allTextContents();
  step("history: " + JSON.stringify(rows));
  if (!rows.some((r) => r.startsWith("withdrawal")) || !rows.some((r) => r.startsWith("deposit"))) throw new Error("history missing rows");
  await page.screenshot({ path: `${OUT}/2-settled.png` });
} catch (e) { failed = e; step("FAILED: " + e.message); await page.screenshot({ path: `${OUT}/failure.png` }).catch(() => {}); }
await browser.close();
fs.writeFileSync(`${OUT}/flow.log.txt`, log.join("\n") + "\n" + (failed ? "RESULT: FAIL\n" : "RESULT: PASS\n"));
process.exit(failed ? 1 : 0);
