import { createPublicClient, http, type PublicClient } from "viem";
import { vaultAbi } from "./abi.js";

export interface BlockHeader { number: bigint; hash: string; parentHash: string }
export interface VaultLog {
  blockNumber: bigint; blockHash: string; transactionHash: string; transactionIndex: number; logIndex: number;
  kind: "deposit" | "withdrawal"; owner: string; recipient: string | null; amount: bigint; nonce: bigint | null;
}
/** Everything the indexer needs from a chain. Tests substitute a scripted fake. */
export interface ChainRpc {
  getChainId(): Promise<number>;
  getHead(): Promise<bigint>;
  getHeader(n: bigint): Promise<BlockHeader | null>;
  getVaultLogs(from: bigint, to: bigint, contract: string): Promise<VaultLog[]>;
}
export class RpcError extends Error { constructor(m: string, readonly transient = true) { super(m); this.name = "RpcError"; } }
export class InconsistentRpcResponse extends RpcError { constructor(m: string) { super(m, true); this.name = "InconsistentRpcResponse"; } }

export function viemRpc(url: string, timeoutMs = 5000): ChainRpc {
  const client: PublicClient = createPublicClient({ cacheTime: 0, transport: http(url, { timeout: timeoutMs, retryCount: 0 }) }) // cacheTime 0: viem otherwise caches eth_blockNumber for ~4s;
  const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); } catch (e) { throw new RpcError((e as Error).message.split("\n")[0] ?? "rpc error"); }
  };
  return {
    getChainId: () => wrap(() => client.getChainId()),
    getHead: () => wrap(() => client.getBlockNumber()),
    async getHeader(n) {
      const b = await wrap(() => client.getBlock({ blockNumber: n }).catch((e) => (/not found/i.test(String(e)) ? null : Promise.reject(e))));
      return b && b.hash ? { number: b.number!, hash: b.hash, parentHash: b.parentHash } : null;
    },
    async getVaultLogs(from, to, contract) {
      const logs = await wrap(() =>
        client.getLogs({ address: contract as `0x${string}`, events: [vaultAbi[0], vaultAbi[1]], fromBlock: from, toBlock: to, strict: true }),
      );
      return logs
        .filter((l) => !l.removed && l.blockHash && l.blockNumber !== null && l.transactionHash && l.logIndex !== null && l.transactionIndex !== null)
        .map((l) => ({
          blockNumber: l.blockNumber!, blockHash: l.blockHash!, transactionHash: l.transactionHash!,
          transactionIndex: l.transactionIndex!, logIndex: l.logIndex!,
          kind: l.eventName === "Deposited" ? ("deposit" as const) : ("withdrawal" as const),
          owner: (l.args.owner as string).toLowerCase(),
          recipient: l.eventName === "Withdrawn" ? (l.args.recipient as string).toLowerCase() : null,
          amount: l.args.amount as bigint,
          nonce: l.eventName === "Withdrawn" ? (l.args.nonce as bigint) : null,
        }));
    },
  };
}
