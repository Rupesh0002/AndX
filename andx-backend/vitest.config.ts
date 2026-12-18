import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000, hookTimeout: 60_000,
    fileParallelism: false, // integration tests share one anvil chain
    reporters: process.env.EVIDENCE_JSON ? ["default", "json"] : ["default"],
    outputFile: process.env.EVIDENCE_JSON ? { json: process.env.EVIDENCE_JSON } : undefined,
  },
});
