// Copyright (C) 2026 Devyy contributors
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

import { expect, test } from "@playwright/test";

test("installed extension settings appear in the Devyy settings menu", async ({
  page,
}) => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  await page.addInitScript(() => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    (window as unknown as { extensionCalls: typeof calls }).extensionCalls =
      calls;
    const installed = [
      {
        id: "fixture.theme",
        name: "Fixture theme",
        publisher: "fixture",
        version: "1.0.0",
        description: "A fixture extension.",
        enabled: true,
        hasRuntime: false,
        contributes: {
          themes: [],
          configuration: {
            title: "Fixture theme",
            properties: {
              "fixture.showBanner": {
                type: "boolean",
                default: true,
                description: "Show the fixture banner.",
              },
              "fixture.level": {
                type: "number",
                default: 2,
                minimum: 0,
                maximum: 5,
                description: "How much detail to show.",
              },
            },
          },
        },
      },
      {
        id: "fixture.plain",
        name: "Plain fixture",
        publisher: "fixture",
        version: "1.0.0",
        description: "A fixture without settings.",
        enabled: true,
        hasRuntime: false,
        contributes: {},
      },
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main" },
        },
        transformCallback: () => 1,
        unregisterCallback: () => {},
        unregisterListener: () => {},
        invoke: async (command: string, args: Record<string, unknown>) => {
          if (command === "account_request") return null;
          if (command === "list_extensions") return installed;
          if (command === "plugin:event|listen") return 1;
          if (command === "extension_host_request") {
            calls.push({ method: String(args.method), params: args.params });
            if (args.method === "readConfiguration")
              return { "fixture.showBanner": false, "fixture.level": 3 };
            return null;
          }
          return [];
        },
      },
    });
  });
  await page.goto("/?playground=1");
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Preferences" });
  await expect(settings).toBeVisible();
  await settings.getByRole("tab", { name: "Extensions", exact: true }).click();
  await expect(
    settings.getByRole("region", { name: "Extension settings" }),
  ).toBeVisible();
  await settings.getByText("Plain fixture", { exact: true }).click();
  await expect(
    settings.getByText("This extension has no settings."),
  ).toBeVisible();
  await settings.getByText("Fixture theme", { exact: true }).click();
  await expect(
    settings.getByText("This extension has no settings."),
  ).toBeHidden();
  // The current value is read from the extension host.
  await expect(
    settings.getByRole("switch", { name: "Show Banner" }),
  ).toHaveAttribute("aria-checked", "false");
  await expect(settings.getByLabel("Level", { exact: true })).toHaveValue("3");
});
