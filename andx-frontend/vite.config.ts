import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [react()],
  test: { env: { VITE_CHAIN_ID: "31337", VITE_VAULT_ADDRESS: "0x5FbDB2315678afecb367f032d93f642f64180aa3", VITE_ENABLE_DEMO_WALLET: "1" }, environment: "jsdom", include: ["test/**/*.test.{ts,tsx}"], globals: false },
});
