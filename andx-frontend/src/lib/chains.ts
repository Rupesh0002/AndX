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

/** Minimum priority fee (tip) a chain's nodes accept. Polygon Amoy rejects tips below 25 gwei ("gas price below minimum"). */
const MIN_PRIORITY_FEE_WEI: Record<number, bigint> = { [AMOY_CHAIN_ID]: 25_000_000_000n };

/**
 * Fee fields to pass with a transaction so wallets that suggest too small a tip (MetaMask suggests ~1.5 gwei) still produce a valid one.
 * Returns {} for chains with no minimum (local anvil), leaving the wallet's own estimate untouched.
 */
export async function chainFees(
  pub: { estimateFeesPerGas(): Promise<{ maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }> },
  chainId: number,
): Promise<{ maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }> {
  const min = MIN_PRIORITY_FEE_WEI[chainId];
  if (!min) return {};
  const est = await pub.estimateFeesPerGas();
  const tip = est.maxPriorityFeePerGas && est.maxPriorityFeePerGas > min ? est.maxPriorityFeePerGas : min;
  const bump = tip - (est.maxPriorityFeePerGas ?? 0n);                      // keep the base-fee part of the estimate, raise only the tip
  const maxFee = (est.maxFeePerGas ?? 0n) + (bump > 0n ? bump : 0n);
  return { maxPriorityFeePerGas: tip, maxFeePerGas: maxFee > tip * 2n ? maxFee : tip * 2n };
}
