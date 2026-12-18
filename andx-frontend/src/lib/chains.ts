import { foundry, polygonAmoy } from "viem/chains";
import type { Chain, EIP1193Provider } from "viem";

export const LOCAL_CHAIN_ID = 31337;
export const AMOY_CHAIN_ID = 80002;

export function chainFor(id: number): Chain {
  if (id === LOCAL_CHAIN_ID) return foundry;
  if (id === AMOY_CHAIN_ID) return polygonAmoy;
  throw new Error(`unsupported VITE_CHAIN_ID ${id}`);
}

/** Ask the injected wallet to switch to (or add, then switch to) the configured chain. */
export async function switchWalletChain(
  provider: EIP1193Provider,
  chain: Chain,
): Promise<void> {
  const chainId = `0x${chain.id.toString(16)}`;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainId as `0x${string}` }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e; // 4902 = chain not added yet
    await (provider as unknown as { request(a: object): Promise<unknown> }).request({ method: "wallet_addEthereumChain", params: [{
      chainId, chainName: chain.name, nativeCurrency: chain.nativeCurrency,
      rpcUrls: [chain.rpcUrls.default.http[0]], blockExplorerUrls: chain.blockExplorers ? [chain.blockExplorers.default.url] : [],
    }] });
  }
}
