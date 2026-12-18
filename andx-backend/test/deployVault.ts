import { createPublicClient, createWalletClient, http } from "viem";
import { foundry } from "viem/chains";
import { vaultBytecode, vaultAbi } from "../src/chain/abi.js";
import { testAccounts } from "../src/scripts/accounts.js";

/**
 * TEST-ONLY: deploys a throwaway vault to a local anvil (31337) for the integration tests.
 * The real deployment is done from the contract project: andx-solidity (`npm run deploy:amoy`).
 */
export async function deployVault(rpcUrl: string) {
  const pub = createPublicClient({ chain: foundry, transport: http(rpcUrl) });
  const chainId = await pub.getChainId();
  if (chainId !== 31337) throw new Error(`test deploy helper only works on local anvil (31337), got ${chainId}`);
  const account = testAccounts[0]!;
  const wallet = createWalletClient({ chain: foundry, transport: http(rpcUrl), account });
  const txHash = await wallet.deployContract({ abi: vaultAbi, bytecode: vaultBytecode });
  const rc = await pub.waitForTransactionReceipt({ hash: txHash });
  if (rc.status !== "success" || !rc.contractAddress) throw new Error("deployment failed");
  return { contract: rc.contractAddress, deploymentBlock: Number(rc.blockNumber), txHash, deployer: account.address, chainId };
}
