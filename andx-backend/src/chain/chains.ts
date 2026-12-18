import { foundry, polygonAmoy } from "viem/chains";
import type { Chain } from "viem";

export const LOCAL_CHAIN_ID = 31337;
export const AMOY_CHAIN_ID = 80002;

/** Per-chain tuning. Used as defaults; any of these can still be overridden by an env var of the same purpose. */
export interface ChainProfile {
  chain: Chain;
  confirmationsOnDeploy: number;
  maxBlocksPerRequest: number; // public RPCs cap eth_getLogs ranges
  pollIntervalMs: number;
  maxReorgDepth: number;
  staleLagBlocks: number;
  heartbeatStaleMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  retryMaxAttempts: number;
}

/** The ONLY place chain-specific values live. Select a chain with CHAIN_ID in .env. */
export const CHAIN_PROFILES: Record<number, ChainProfile> = {
  [LOCAL_CHAIN_ID]: {
    chain: foundry, confirmationsOnDeploy: 1,
    maxBlocksPerRequest: 100, pollIntervalMs: 1000, maxReorgDepth: 3, staleLagBlocks: 5, heartbeatStaleMs: 30_000,
    retryBaseMs: 500, retryMaxMs: 15_000, retryMaxAttempts: 6,
  },
  [AMOY_CHAIN_ID]: { // Polygon Amoy testnet: ~2 s blocks, public RPC, reorgs more likely than local
    chain: polygonAmoy, confirmationsOnDeploy: 3,
    maxBlocksPerRequest: 500, pollIntervalMs: 2000, maxReorgDepth: 10, staleLagBlocks: 15, heartbeatStaleMs: 60_000,
    retryBaseMs: 1000, retryMaxMs: 30_000, retryMaxAttempts: 8,
  },
};

export function profileFor(chainId: number): ChainProfile {
  const p = CHAIN_PROFILES[chainId];
  if (!p) throw new Error(`unsupported CHAIN_ID ${chainId} (supported: ${Object.keys(CHAIN_PROFILES).join(", ")})`);
  return p;
}
export const chainFor = (chainId: number): Chain => profileFor(chainId).chain;
