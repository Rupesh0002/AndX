export interface AccountView { address: string; balanceWei: string; nonce: string; indexedBlock: number; indexedHash: string; chainHead: number; stale: boolean; staleReason?: string }
export interface HistoryItem { id: string; kind: "deposit" | "withdrawal"; owner: string; recipient: string | null; amountWei: string; nonce: string | null; blockNumber: number; blockHash: string; transactionHash: string; transactionIndex: number; logIndex: number }
export interface HistoryPage { items: HistoryItem[]; nextCursor: string | null; indexedBlock: number; indexedHash: string; stale: boolean }

export class ApiError extends Error { constructor(readonly status: number, readonly code: string, m: string) { super(m); } }

export function createApi(baseUrl: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  const base = baseUrl.replace(/\/$/, "");
  async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const r = await fetchImpl(base + path, { signal, headers: { accept: "application/json" } });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new ApiError(r.status, (body as { code?: string }).code ?? "HTTP_" + r.status, (body as { message?: string }).message ?? r.statusText);
    return body as T;
  }
  return {
    account: (addr: string, s?: AbortSignal) => get<AccountView>(`/v1/accounts/${addr}`, s),
    historyPage: (addr: string, cursor?: string | null, limit = 20, s?: AbortSignal) =>
      get<HistoryPage>(`/v1/accounts/${addr}/history?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, s),
    /**
     * Loads up to `maxPages` pages. If the server says CURSOR_REORG the snapshot was orphaned:
     * restart from page 1 (bounded restarts) instead of showing a mix of branches.
     */
    async history(addr: string, pages = 1, limit = 20, s?: AbortSignal): Promise<HistoryPage & { restarted: number }> {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          let page = await this.historyPage(addr, null, limit, s);
          const items = [...page.items];
          for (let p = 1; p < pages && page.nextCursor; p++) { page = await this.historyPage(addr, page.nextCursor, limit, s); items.push(...page.items); }
          return { ...page, items, restarted: attempt };
        } catch (e) { if (e instanceof ApiError && e.code === "CURSOR_REORG") continue; throw e; }
      }
      throw new ApiError(409, "CURSOR_REORG", "chain keeps reorganising; try again");
    },
  };
}
