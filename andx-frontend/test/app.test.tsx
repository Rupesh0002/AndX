import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import App from "../src/App";

const ACC1 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", ACC2 = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ZH = "0x" + "00".repeat(32);

function installFakeWallet(state: { accounts: string[]; chainId: number }) {
  const handlers: Record<string, Array<(x?: unknown) => void>> = {};
  const provider = {
    request: vi.fn(async ({ method }: { method: string }) => method === "eth_chainId" ? "0x" + state.chainId.toString(16) : state.accounts),
    on: (e: string, h: () => void) => { (handlers[e] ??= []).push(h); },
    removeListener: (e: string, h: () => void) => { handlers[e] = (handlers[e] ?? []).filter((x) => x !== h); },
  };
  (window as unknown as { ethereum: unknown }).ethereum = provider;
  return { emit: (e: string) => handlers[e]?.forEach((h) => h()), provider };
}
function mockApi(items: unknown[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.includes("/history")) return new Response(JSON.stringify({ items, nextCursor: null, indexedBlock: 5, indexedHash: ZH, stale: false }));
    return new Response(JSON.stringify({ address: ACC1.toLowerCase(), balanceWei: "9007199254740993", nonce: "0", indexedBlock: 5, indexedHash: ZH, chainHead: 5, stale: false }));
  }));
}
beforeEach(() => mockApi());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("App", () => {
  it("shows the projected balance exactly (> 2^53) after connect", async () => {
    installFakeWallet({ accounts: [ACC1], chainId: 31337 });
    render(<App />); fireEvent.click(screen.getByText("Connect browser wallet"));
    await waitFor(() => expect(screen.getByTestId("balance").parentElement!.textContent).toContain("raw 9007199254740993 wei"));
    expect(screen.getByTestId("chain").textContent).toBe("31337");
  });

  it("wrong chain: banner shown and deposit / review are disabled", async () => {
    installFakeWallet({ accounts: [ACC1], chainId: 1 });
    render(<App />); fireEvent.click(screen.getByText("Connect browser wallet"));
    await waitFor(() => screen.getByTestId("wrong-chain"));
    expect((screen.getByTestId("deposit-btn") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("recipient"), { target: { value: ACC2 } });
    fireEvent.change(screen.getByLabelText("withdraw amount"), { target: { value: "0.000001" } });
    expect((screen.getByTestId("review-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("overdraft is blocked before signing; review shows recipient/amount/chain/fee", async () => {
    installFakeWallet({ accounts: [ACC1], chainId: 31337 });
    render(<App />); fireEvent.click(screen.getByText("Connect browser wallet"));
    await waitFor(() => screen.getByTestId("account"));
    await waitFor(() => expect(screen.getByTestId("balance").parentElement!.textContent).toContain("raw"));
    fireEvent.change(screen.getByLabelText("recipient"), { target: { value: ACC2 } });
    fireEvent.change(screen.getByLabelText("withdraw amount"), { target: { value: "1" } });   // 1 ETH > 0.009 ETH balance
    expect(screen.getByTestId("form-error").textContent).toMatch(/exceeds/);
    expect((screen.getByTestId("review-btn") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("withdraw amount"), { target: { value: "0.001" } });
    fireEvent.click(screen.getByTestId("review-btn"));
    expect(screen.getByTestId("review-recipient").textContent).toBe(ACC2);
    expect(screen.getByTestId("review-amount").textContent).toBe("0.001 ETH");
    expect(screen.getByTestId("review").textContent).toContain("chain 31337");
    expect(screen.getByTestId("fee")).toBeTruthy();
  });

  it("wallet ACCOUNT change invalidates the open review", async () => {
    const w = installFakeWallet({ accounts: [ACC1], chainId: 31337 });
    render(<App />); fireEvent.click(screen.getByText("Connect browser wallet"));
    await waitFor(() => expect(screen.getByTestId("balance").parentElement!.textContent).toContain("raw"));
    fireEvent.change(screen.getByLabelText("recipient"), { target: { value: ACC2 } });
    fireEvent.change(screen.getByLabelText("withdraw amount"), { target: { value: "0.001" } });
    fireEvent.click(screen.getByTestId("review-btn")); expect(screen.queryByTestId("review")).not.toBeNull();
    await act(async () => { w.provider.request.mockImplementation(async ({ method }: { method: string }) => method === "eth_chainId" ? "0x7a69" : [ACC2]); w.emit("accountsChanged"); });
    await waitFor(() => expect(screen.getByTestId("account").textContent).toBe(ACC2));
    expect(screen.queryByTestId("review")).toBeNull();                    // outstanding state dropped
  });

  it("wallet CHAIN change invalidates the open review and disables actions", async () => {
    const w = installFakeWallet({ accounts: [ACC1], chainId: 31337 });
    render(<App />); fireEvent.click(screen.getByText("Connect browser wallet"));
    await waitFor(() => expect(screen.getByTestId("balance").parentElement!.textContent).toContain("raw"));
    fireEvent.change(screen.getByLabelText("recipient"), { target: { value: ACC2 } });
    fireEvent.change(screen.getByLabelText("withdraw amount"), { target: { value: "0.001" } });
    fireEvent.click(screen.getByTestId("review-btn"));
    await act(async () => { w.provider.request.mockImplementation(async ({ method }: { method: string }) => method === "eth_chainId" ? "0x1" : [ACC1]); w.emit("chainChanged"); });
    await waitFor(() => screen.getByTestId("wrong-chain"));
    expect(screen.queryByTestId("review")).toBeNull();
  });

  it("renders hostile history strings as inert text (no HTML injection)", async () => {
    const evil = `<img src=x onerror="window.__pwned=1">`;
    mockApi([{ id: "1", kind: "withdrawal", owner: ACC1, recipient: evil, amountWei: "<b>1</b>", nonce: "0", blockNumber: 1, blockHash: ZH, transactionHash: ZH, transactionIndex: 0, logIndex: 0 }]);
    installFakeWallet({ accounts: [ACC1], chainId: 31337 });
    const { container } = render(<App />); fireEvent.click(screen.getByText("Connect browser wallet"));
    await waitFor(() => expect(container.textContent).toContain(evil));
    expect(container.querySelector("img")).toBeNull(); expect(container.querySelector("b")).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("stale indexer is surfaced to the user", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("/history") ? new Response(JSON.stringify({ items: [], nextCursor: null, indexedBlock: 1, indexedHash: ZH, stale: true })) :
      new Response(JSON.stringify({ address: ACC1, balanceWei: "1", nonce: "0", indexedBlock: 1, indexedHash: ZH, chainHead: 50, stale: true, staleReason: "LAG_49_BLOCKS" }))));
    installFakeWallet({ accounts: [ACC1], chainId: 31337 });
    render(<App />); fireEvent.click(screen.getByText("Connect browser wallet"));
    await waitFor(() => expect(screen.getByTestId("stale").textContent).toContain("LAG_49_BLOCKS"));
  });
});
