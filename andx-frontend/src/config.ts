/**
 * Runtime config: the contract address is only known after `make seed` deploys it, so the container writes
 * /config.json at start (from the shared deployments.json). Falls back to Vite build-time env for dev.
 */
export const config = {
  apiUrl: import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8081",
  rpcUrl: import.meta.env.VITE_RPC_URL ?? "http://127.0.0.1:8545",
  vault: (import.meta.env.VITE_VAULT_ADDRESS ?? "") as `0x${string}`,
  chainId: Number(import.meta.env.VITE_CHAIN_ID ?? 31337),
};
export async function loadRuntimeConfig(): Promise<void> {
  try {
    const r = await fetch("/config.json", { cache: "no-store" });
    if (!r.ok) return;
    const j = (await r.json()) as Partial<typeof config>;
    if (j.apiUrl) config.apiUrl = j.apiUrl;
    if (j.rpcUrl) config.rpcUrl = j.rpcUrl;
    if (j.vault) config.vault = j.vault;
    if (j.chainId) config.chainId = Number(j.chainId);
  } catch { /* no runtime config: keep build-time values */ }
}
