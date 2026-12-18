import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import type { Wallet } from "../lib/wallet";

export interface Session { wallet: Wallet; account: Address; chainId: number; epoch: number }

/**
 * Tracks the connected wallet. ANY account or chain change bumps `epoch`, which callers use to
 * invalidate every outstanding UI state (see withdrawFlow). The epoch is also readable synchronously
 * via `epochRef` so async continuations can compare against the live value.
 */
export function useWalletSession() {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const epochRef = useRef(0);
  const walletRef = useRef<Wallet | null>(null);

  const refresh = useCallback(async () => {
    const w = walletRef.current; if (!w) return;
    try {
      const [accts, chainId] = await Promise.all([w.accounts(), w.chainId()]);
      epochRef.current += 1;                                   // invalidate outstanding state on every wallet event
      setSession(accts[0] ? { wallet: w, account: accts[0], chainId, epoch: epochRef.current } : null);
    } catch (e) { setError((e as Error).message?.split("\n")[0] ?? "wallet error"); }
  }, []);

  const connect = useCallback(async (w: Wallet) => { walletRef.current = w; setError(null); await refresh(); }, [refresh]);
  const disconnect = useCallback(() => { epochRef.current += 1; walletRef.current = null; setSession(null); }, []);

  useEffect(() => session?.wallet.subscribe(() => { void refresh(); }), [session?.wallet, refresh]);
  return { session, error, connect, disconnect, epochRef };
}
