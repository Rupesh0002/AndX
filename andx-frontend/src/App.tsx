import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { createPublicClient, http, isAddress, type Address, type Hex } from "viem";
import { chainFees, chainFor, switchWalletChain } from "./lib/chains";
import { config } from "./config";
import { createApi, type AccountView, type HistoryItem } from "./lib/api";
import { formatWei, parseEtherStrict } from "./lib/money";
import { classifyError, flowReducer, CONFIRMATIONS, type Flow } from "./lib/withdrawFlow";
import { domain, vaultAbi, withdrawTypes } from "./lib/vault";
import { demoWallet, injectedWallet, type Wallet } from "./lib/wallet";
import { useWalletSession } from "./hooks/useWalletSession";

const api = createApi(config.apiUrl);
const pub = createPublicClient({ chain: chainFor(config.chainId), cacheTime: 0, transport: http(config.rpcUrl) });
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;
const demoAllowed = () => config.chainId === 31337 && (import.meta.env.VITE_ENABLE_DEMO_WALLET === "1" || /[?&]demo=1\b/.test(location.search));

export default function App() {
  const { session, error: walletError, connect, disconnect, epochRef } = useWalletSession();
  const [account, setAccount] = useState<AccountView | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [apiError, setApiError] = useState<string | null>(null);
  const [flow, dispatch] = useReducer(flowReducer, { s: "idle" } as Flow);
  const [depositInput, setDepositInput] = useState("");
  const [depositMsg, setDepositMsg] = useState<string | null>(null);
  const [recipient, setRecipient] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [fee, setFee] = useState<string | null>(null);
  const [submitAs, setSubmitAs] = useState<Address | "">("");

  const wrongChain = !!session && session.chainId !== config.chainId;
  const epoch = session?.epoch ?? -1;

  // ---- Invalidate ALL transient UI state whenever the wallet account/chain changes (epoch bump) ----
  useEffect(() => { dispatch({ t: "reset" }); setDepositMsg(null); setFee(null); setSubmitAs(""); }, [epoch]);

  // ---- Read projection (never the chain directly for balances) ----
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!session) return;
    try {
      const [a, h] = await Promise.all([api.account(session.account, signal), api.history(session.account, 1, 20, signal)]);
      if (epochRef.current !== session.epoch) return;      // late response for an old wallet session: drop
      setAccount(a); setHistory(h.items); setApiError(null);
    } catch (e) { if ((e as Error).name !== "AbortError") setApiError((e as Error).message); }
  }, [session, epochRef]);
  useEffect(() => { setAccount(null); setHistory([]); if (!session) return; const c = new AbortController(); void refresh(c.signal); const id = setInterval(() => void refresh(), 2000); return () => { c.abort(); clearInterval(id); }; }, [session, refresh]);

  // ---- Reconciliation: after inclusion, only the indexer's state can advance the flow ----
  useEffect(() => {
    if (flow.s !== "included" && flow.s !== "reconciled" && flow.s !== "settled") return;
    if (!session) return;
    const tx = flow.hash, e = flow.epoch;
    const id = setInterval(async () => {
      try {
        const [a, h, head] = await Promise.all([api.account(session.account), api.history(session.account, 1, 20), pub.getBlockNumber()]);
        const hit = h.items.find((i) => i.transactionHash.toLowerCase() === tx.toLowerCase());
        dispatch({ t: "indexed", epoch: e, indexedBlock: a.indexedBlock, txInHistory: hit ? { blockHash: hit.blockHash } : null, head: Number(head) });
        setAccount(a); setHistory(h.items);
      } catch { /* transient: the next tick retries; state is never advanced on errors */ }
    }, 1000);
    return () => clearInterval(id);
  }, [flow, session]);

  // ---- Fee estimate for the review screen ----
  useEffect(() => {
    if (flow.s !== "reviewing" && flow.s !== "signed") { return; }
    let live = true;
    (async () => {
      try {
        const f = { ...(await pub.estimateFeesPerGas()), ...(await chainFees(pub, config.chainId)) };
        const gas = 120_000n; // withdraw() upper-bound estimate: ~75k typical + margin (exact gas is re-estimated by the wallet)
        const max = (f.maxFeePerGas ?? 1_000_000_000n) * gas;
        if (live) setFee(formatWei(max, 8));
      } catch { if (live) setFee(null); }
    })();
    return () => { live = false; };
  }, [flow.s]);

  const connectInjected = () => { if (!window.ethereum) { alert("No injected wallet found. Install a browser wallet, or use ?demo=1 for the test wallet."); return; } void connect(injectedWallet(window.ethereum)); };
  const connectDemo = () => void connect(demoWallet(config.rpcUrl));

  // ---- Deposit ----
  const [depositBusy, setDepositBusy] = useState(false);
  async function deposit() {
    if (!session || wrongChain) return;
    const amt = parseEtherStrict(depositInput);
    if (!amt || amt <= 0n) { setDepositMsg("Enter a positive amount with at most 18 decimals."); return; }
    const e = session.epoch; setDepositBusy(true); setDepositMsg("Confirm the deposit in your wallet…");
    try {
      const hash = await session.wallet.client(session.account).writeContract({ address: config.vault, abi: vaultAbi, functionName: "deposit", value: amt, account: session.account, chain: chainFor(config.chainId), ...(await chainFees(pub, config.chainId)) });
      if (epochRef.current !== e) return;
      setDepositMsg(`Pending ${short(hash)}…`);
      const rc = await pub.waitForTransactionReceipt({ hash });
      if (epochRef.current !== e) return;
      setDepositMsg(rc.status === "success" ? `Included in block ${rc.blockNumber}. Balance updates after the indexer reconciles.` : "Deposit transaction reverted.");
      if (rc.status === "success") setDepositInput("");
    } catch (err) { if (epochRef.current === e) setDepositMsg(classifyError(err).message); }
    finally { setDepositBusy(false); }
  }

  // ---- Withdraw ----
  const parsedAmount = useMemo(() => parseEtherStrict(amountInput), [amountInput]);
  const insufficient = !!(parsedAmount && account && parsedAmount > BigInt(account.balanceWei));
  const recipientValid = isAddress(recipient, { strict: false });
  const formError = !recipientValid ? "Recipient must be a valid address." : !parsedAmount || parsedAmount <= 0n ? "Enter a positive amount (max 18 decimals)." : insufficient ? "Amount exceeds your vault balance." : null;

  const startReview = () => { if (!session || formError || wrongChain) return; dispatch({ t: "review", epoch: session.epoch, recipient, amountWei: parsedAmount! }); };

  async function sign() {
    if (!session || flow.s !== "reviewing") return;
    const e = session.epoch;
    dispatch({ t: "sign", epoch: e });
    try {
      const nonce = await pub.readContract({ address: config.vault, abi: vaultAbi, functionName: "nonces", args: [session.account] });
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 15 * 60);
      const signature = await session.wallet.client(session.account).signTypedData({
        account: session.account, domain: domain(session.chainId, config.vault), types: withdrawTypes, primaryType: "Withdraw",
        message: { owner: session.account, recipient: flow.recipient as Address, amount: flow.amountWei, nonce, deadline },
      });
      dispatch({ t: "signed", epoch: e, nonce, deadline, signature });
    } catch (err) { const c = classifyError(err); dispatch(c.kind === "rejected" ? { t: "rejected", epoch: e, message: c.message } : { t: "fail", epoch: e, message: c.message }); }
  }

  async function submit() {
    if (!session || flow.s !== "signed") return;
    const e = session.epoch;
    const { recipient: rcpt, amountWei, nonce, deadline, signature } = flow;
    dispatch({ t: "submit", epoch: e });
    try {
      const sender = (submitAs || session.account) as Address;        // any account may relay the signed withdrawal
      // (no wallet switch: a switch would bump the epoch and, by design, invalidate this very flow)
      const hash = await session.wallet.client(sender).writeContract({
        address: config.vault, abi: vaultAbi, functionName: "withdraw", account: sender, chain: chainFor(config.chainId), ...(await chainFees(pub, config.chainId)),
        args: [{ owner: session.account, recipient: rcpt as Address, amount: amountWei, nonce, deadline }, signature],
      });
      dispatch({ t: "sent", epoch: e, hash });
      const rc = await pub.waitForTransactionReceipt({ hash });
      dispatch({ t: "receipt", epoch: e, status: rc.status, blockNumber: rc.blockNumber, blockHash: rc.blockHash as Hex });
    } catch (err) { const c = classifyError(err); dispatch(c.kind === "rejected" ? { t: "rejected", epoch: e, message: c.message } : { t: "fail", epoch: e, message: c.message }); }
  }

  const busy = ["signing", "submitting", "pending"].includes(flow.s);
  const stale = account?.stale;

  return (
    <main className="app">
      <h1>AndX Vault <small>chain {config.chainId}</small></h1>

      {!session ? (
        <section aria-label="connect">
          <p className="hero">Deposit into the vault with your wallet, then withdraw to any address by signing a message. Anyone can submit the signed withdrawal.</p>
          <button onClick={connectInjected}>Connect browser wallet</button>{" "}
          {demoAllowed() && <button onClick={connectDemo} data-testid="connect-demo">Use TEST-ONLY demo wallet</button>}
          {walletError && <p role="alert">{walletError}</p>}
        </section>
      ) : (
        <>
          <section aria-label="account">
            <p>Wallet: <code data-testid="account">{session.account}</code> <button onClick={disconnect}>Disconnect</button></p>
            <p>Chain: <strong data-testid="chain">{session.chainId}</strong></p>
            {wrongChain && <p role="alert" data-testid="wrong-chain">Wrong network. Switch your wallet to chain {config.chainId}; actions are disabled.{window.ethereum && session?.wallet.kind === "injected" && <> <button data-testid="switch-chain" onClick={() => void switchWalletChain(window.ethereum!, chainFor(config.chainId)).catch((e) => alert(String((e as Error).message ?? e)))}>Switch network</button></>}</p>}
            {apiError && <p role="alert" data-testid="api-error">Read API error: {apiError}</p>}
            {stale && <p role="status" data-testid="stale">Indexer is stale{account?.staleReason ? ` (${account.staleReason})` : ""}: balances may be out of date. Withdrawals are still safe — the contract is the source of truth.</p>}
            <p>Vault balance: <strong data-testid="balance">{account ? formatWei(account.balanceWei, 6) : "…"} ETH</strong>{account && <small> (raw {account.balanceWei} wei) · nonce {account.nonce} · indexed block {account.indexedBlock}/{account.chainHead}</small>}</p>
          </section>

          <section aria-label="deposit">
            <h2>Deposit</h2>
            <input aria-label="deposit amount" value={depositInput} onChange={(e) => setDepositInput(e.target.value)} placeholder="ETH" />{" "}
            <button disabled={wrongChain || depositBusy} onClick={deposit} data-testid="deposit-btn">Deposit</button>
            {depositMsg && <p role="status" data-testid="deposit-msg">{depositMsg}</p>}
          </section>

          <section aria-label="withdraw">
            <h2>Withdraw (signed typed data)</h2>
            <div><label>Recipient <input aria-label="recipient" value={recipient} onChange={(e) => setRecipient(e.target.value.trim())} /></label></div>
            <div><label>Amount (ETH) <input aria-label="withdraw amount" value={amountInput} onChange={(e) => setAmountInput(e.target.value)} /></label></div>
            {flow.s === "idle" && <button data-testid="review-btn" disabled={!!formError || wrongChain || busy} onClick={startReview}>Review</button>}
            {flow.s === "idle" && formError && (recipient || amountInput) && <small role="note" data-testid="form-error"> {formError}</small>}

            {(flow.s === "reviewing" || flow.s === "signing" || flow.s === "signed" || flow.s === "submitting") && (
              <div role="group" aria-label="review" data-testid="review">
                <p><strong>Review before signing</strong></p>
                <ul>
                  <li>Network: chain {session.chainId}</li>
                  <li>From vault account: <code>{session.account}</code></li>
                  <li>Recipient: <code data-testid="review-recipient">{flow.recipient}</code></li>
                  <li>Amount: <strong data-testid="review-amount">{formatWei(flow.amountWei, 18)} ETH</strong></li>
                  <li>Estimated max network fee (paid by the submitting account): <span data-testid="fee">{fee ? `≤ ${fee} ETH` : "estimating…"}</span></li>
                </ul>
                {flow.s === "reviewing" && <><button data-testid="sign-btn" onClick={sign}>Sign withdrawal</button> <button onClick={() => dispatch({ t: "reset" })}>Cancel</button></>}
                {flow.s === "signing" && <p role="status">Waiting for your signature…</p>}
                {flow.s === "signed" && <>
                  <p role="status" data-testid="signed">Signed (nonce {String(flow.nonce)}, valid 15 min). Choose who submits the transaction:</p>
                  {session.wallet.extra && <select aria-label="submit as" value={submitAs} onChange={(e) => setSubmitAs(e.target.value as Address)}>
                    <option value="">this account ({short(session.account)})</option>
                    {session.wallet.extra.filter((a) => a !== session.account).map((a) => <option key={a} value={a}>relayer {short(a)}</option>)}
                  </select>}{" "}
                  <button data-testid="submit-btn" onClick={submit}>Submit withdrawal</button>
                </>}
                {flow.s === "submitting" && <p role="status">Waiting for transaction submission…</p>}
              </div>
            )}

            {flow.s === "rejected" && <p role="alert" data-testid="rejected">{flow.message} <button onClick={() => dispatch({ t: "reset" })}>OK</button></p>}
            {flow.s === "failed" && <p role="alert" data-testid="failed">Failed: {flow.message} <button onClick={() => dispatch({ t: "reset" })}>OK</button></p>}
            {flow.s === "pending" && <p role="status" data-testid="pending">Transaction {short(flow.hash)} pending… (a hash is not success)</p>}
            {flow.s === "reverted" && <p role="alert" data-testid="reverted">Transaction {short(flow.hash)} REVERTED in block {String(flow.blockNumber)}. Nothing was withdrawn. <button onClick={() => dispatch({ t: "reset" })}>OK</button></p>}
            {flow.s === "included" && <p role="status" data-testid="included">Included in block {String(flow.blockNumber)}. Waiting for the indexer to reconcile…</p>}
            {flow.s === "reconciled" && <p role="status" data-testid="reconciled">Reconciled in indexed state ({flow.confirmations}/{CONFIRMATIONS} confirmations). Not final yet.</p>}
            {flow.s === "settled" && <p role="status" data-testid="settled">Settled locally: reconciled with {flow.confirmations} confirmations. This is a local dev chain; this is not a finality guarantee. <button onClick={() => dispatch({ t: "reset" })}>New withdrawal</button></p>}
            {flow.s === "reorged" && <p role="alert" data-testid="reorged">The transaction is no longer in the canonical chain (reorg). Check your balance and retry if needed. <button onClick={() => dispatch({ t: "reset" })}>OK</button></p>}
          </section>

          <section aria-label="history">
            <h2>History</h2>
            {history.length === 0 ? <p>No activity yet.</p> : (
              <table><thead><tr><th>Kind</th><th>Amount (wei)</th><th>Recipient</th><th>Nonce</th><th>Block</th><th>Tx</th></tr></thead>
                <tbody>{history.map((h) => (
                  <tr key={h.id}><td>{h.kind}</td><td>{h.amountWei}</td><td>{h.recipient ?? "—"}</td><td>{h.nonce ?? "—"}</td><td>{h.blockNumber}</td><td><code>{short(h.transactionHash)}</code></td></tr>
                ))}</tbody></table>
            )}
          </section>
        </>
      )}
    </main>
  );
}
