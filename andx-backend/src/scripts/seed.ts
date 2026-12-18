/** Optional LOCAL demo data (anvil only): one demo deposit for TEST-ONLY account #1 on the CONTRACT_ADDRESS from .env. Does not deploy. */
import { parseEther, createPublicClient, createWalletClient, http } from "viem";
import { foundry } from "viem/chains";
import { vaultAbi } from "../chain/abi.js";
import { testAccounts } from "./accounts.js";

const rpc = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const contract = process.env.CONTRACT_ADDRESS as `0x${string}` | undefined;
if (!contract) throw new Error("set CONTRACT_ADDRESS (deploy from andx-solidity first)");
const pub = createPublicClient({ chain: foundry, transport: http(rpc) });
if ((await pub.getChainId()) !== 31337) throw new Error("seed is local-anvil only");
const bal = await pub.readContract({ address: contract, abi: vaultAbi, functionName: "balances", args: [testAccounts[1]!.address] });
if (bal === 0n) {
  const w = createWalletClient({ chain: foundry, transport: http(rpc), account: testAccounts[1]! });
  const h = await w.writeContract({ address: contract, abi: vaultAbi, functionName: "deposit", value: parseEther("2") });
  await pub.waitForTransactionReceipt({ hash: h });
  console.log("seeded demo deposit for", testAccounts[1]!.address);
}
