import { pathToFileURL } from "node:url";
import { test as base, expect } from "@playwright/test";
import { startDashboard } from "../../src/admin/server.ts";
import { operatorFixture } from "../host-operator-fixtures.js";

export { expect };

export const test = base.extend({
  // The shared node:test fixtures register their cleanup with `t.after`.
  cleanup: async ({}, use) => {
    const steps = [];
    await use({ after: (step) => steps.push(step) });
    for (const step of steps.reverse()) await step();
  },

  // A real host with three synthetic agents, in a temporary directory.
  hab: async ({ cleanup }, use) => {
    await use(await operatorFixture(cleanup));
  },

  // Requests that a test makes fail on purpose. Everything else must be clean.
  expectedFailures: async ({}, use) => {
    await use(new Set());
  },

  pageErrors: [
    async ({ page, expectedFailures }, use) => {
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("console", (message) => {
        if (message.type() !== "error") return;
        const { url } = message.location();
        const path = URL.canParse(url) ? new URL(url).pathname : url;
        // The page has no icon; the browser asks for one by itself.
        if (path === "/favicon.ico" || expectedFailures.has(path)) return;
        errors.push(message.text() + " " + path);
      });
      await use();
      expect(errors, "画面にエラーが出ていない").toEqual([]);
    },
    { auto: true },
  ],

  // Opens the dashboard the way a person does: from the launcher file.
  open: async ({ page, cleanup }, use) => {
    await use(async (configPath, options) => {
      const dashboard = await startDashboard(configPath, options);
      cleanup.after(() => dashboard.close());
      await page.goto(pathToFileURL(dashboard.launcherPath).href);
      await page.getByRole("button", { name: "HAB を開く" }).click();
      await expect(
        page.getByRole("heading", { name: "登録一覧" }),
      ).toBeVisible();
      return dashboard;
    });
  },
});
