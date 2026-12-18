import { config } from "../config";
import { createWalletClient, custom, http, type Address, type Hex, type WalletClient, type EIP1193Provider } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainFor } from "./chains";

/** Abstraction over "a wallet": injected EIP-1193 (MetaMask etc.) or the TEST-ONLY demo wallet. */
export interface Wallet {
  kind: "injected" | "demo";
  label: string;
  accounts(): Promise<Address[]>;
  chainId(): Promise<number>;
  client(account: Address): WalletClient;
  subscribe(onChange: () => void): () => void;
  /** demo wallet only: switch the active account (e.g. to submit from a different account than the signer) */
  switchTo?(addr: Address): void;
  readonly extra?: Address[];
}

export function injectedWallet(provider: EIP1193Provider): Wallet {
  return {
    kind: "injected", label: "Browser wallet",
    accounts: async () => (await provider.request({ method: "eth_requestAccounts" })) as Address[],
    chainId: async () => Number(await provider.request({ method: "eth_chainId" })),
    client: (account) => createWalletClient({ account, chain: chainFor(config.chainId), transport: custom(provider) }),
    subscribe(cb) {
      provider.on?.("accountsChanged", cb as never); provider.on?.("chainChanged", cb as never);
      return () => { provider.removeListener?.("accountsChanged", cb as never); provider.removeListener?.("chainChanged", cb as never); };
    },
  };
}

/**
 * TEST-ONLY demo wallet. Uses the PUBLIC Anvil dev keys (anyone can read them in the Foundry docs).
 * It refuses to talk to any chain other than 31337 and is only offered when the page is served with
 * VITE_ENABLE_DEMO_WALLET=1 or ?demo=1 on localhost. NEVER put a real key here.
 */
export const DEMO_KEYS: Hex[] = [
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
export function demoWallet(rpcUrl: string, listeners = new Set<() => void>()): Wallet {
  const accts = DEMO_KEYS.map((k) => privateKeyToAccount(k));
  let active = 0;
  return {
    kind: "demo", label: "TEST-ONLY demo wallet (public Anvil key)",
    extra: accts.map((a) => a.address),
    accounts: async () => [accts[active]!.address],
    chainId: async () => 31337,
    client: (address) => createWalletClient({ account: accts.find((a) => a.address === address) ?? accts[active]!, chain: chainFor(config.chainId), transport: http(rpcUrl) }),
    subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    switchTo(addr) { const i = accts.findIndex((a) => a.address === addr); if (i >= 0) { active = i; listeners.forEach((l) => l()); } },
  };
}
