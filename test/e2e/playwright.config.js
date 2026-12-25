import { join } from "node:path";
import { tmpdir } from "node:os";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testMatch: "*.e2e.js",
  outputDir: join(tmpdir(), "hab-e2e-results"),
  // Each test starts its own host and dashboard on free loopback ports.
  workers: 1,
  forbidOnly: true,
  reporter: "list",
  use: {
    // The installed Google Chrome, so no browser download is needed.
    channel: "chrome",
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
    permissions: [],
  },
});
