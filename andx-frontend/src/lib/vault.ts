import { parseAbi } from "viem";
export const vaultAbi = parseAbi([
  "function deposit() payable",
  "function withdraw((address owner,address recipient,uint256 amount,uint256 nonce,uint256 deadline) auth, bytes signature)",
  "function nonces(address) view returns (uint256)",
  "function balances(address) view returns (uint256)",
]);
export const withdrawTypes = {
  Withdraw: [
    { name: "owner", type: "address" }, { name: "recipient", type: "address" }, { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
} as const;
/** EIP-712 domain: must equal AndxVault's (name "AndX Vault", version "1", chainId, verifyingContract). */
export const domain = (chainId: number, verifyingContract: `0x${string}`) => ({ name: "AndX Vault", version: "1", chainId, verifyingContract }) as const;
