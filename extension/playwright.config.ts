// The extension's pages in a real browser: npm run test:ui (esbuild has put the tests of test/ui in dist/test/ui).
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "dist/test/ui",
  testMatch: "*.spec.js",
  outputDir: "dist/test/ui-results",
  fullyParallel: true,
  workers: 4,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  timeout: 20_000,
  expect: { timeout: 5_000 },
  use: { viewport: { width: 1280, height: 800 }, trace: "retain-on-failure", screenshot: "only-on-failure" },
});
