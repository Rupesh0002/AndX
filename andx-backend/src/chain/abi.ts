import { parseAbi } from "viem";
import artifact from "../../artifacts/AndxVault.json" with { type: "json" };

export const vaultAbi = parseAbi([
  "event Deposited(address indexed owner, uint256 amount)",
  "event Withdrawn(address indexed owner, address indexed recipient, uint256 amount, uint256 nonce)",
  "function deposit() payable",
  "function withdraw((address owner,address recipient,uint256 amount,uint256 nonce,uint256 deadline) auth, bytes signature)",
  "function digest((address owner,address recipient,uint256 amount,uint256 nonce,uint256 deadline) auth) view returns (bytes32)",
  "function balances(address) view returns (uint256)",
  "function nonces(address) view returns (uint256)",
  "function totalLiability() view returns (uint256)",
]);
export const vaultBytecode = artifact.bytecode as `0x${string}`;

/** EIP-712 typed data: must match AndxVault.digest exactly. */
export const withdrawTypes = {
  Withdraw: [
    { name: "owner", type: "address" },
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
export const eip712Domain = (chainId: number, verifyingContract: `0x${string}`) =>
  ({ name: "AndX Vault", version: "1", chainId, verifyingContract }) as const;
