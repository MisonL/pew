import { defineConfig } from "vitest/config";

/**
 * The real-runner integration lane.
 *
 * `scripts/__tests__/e2e-runner-integration.test.ts` spawns the actual
 * E2E runner (one case boots a full `next dev`) to verify its cleanup on
 * interrupt and startup failure. Those cases are hang detectors measured in
 * minutes, so they are excluded from the default suite (vitest.config.ts)
 * and run here instead — a dedicated lane in CI, untouched locally by
 * `bun run test`.
 */
export default defineConfig({
  test: {
    include: ["scripts/__tests__/e2e-runner-integration.test.ts"],
    testTimeout: 1_200_000,
    hookTimeout: 120_000,
    teardownTimeout: 60_000,
    // One worker: the cases bind fixed host ports (37020/37021) and would
    // collide with each other in parallel.
    fileParallelism: false,
  },
});
