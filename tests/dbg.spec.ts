import { expect, test } from "@playwright/test";
test("debug menu", async ({ page }) => {
  page.on("pageerror", (e) => console.log("PAGEERROR:", e.message));
  await page.addInitScript(() => {
    const path = "/virtual/devyy-ssh";
    const server = {
      id: "server",
      label: "Build server",
      host: "server.example.test",
      user: "dev",
      sshPort: 22,
      localPort: 3000,
      remotePort: 3000,
      remotePath: "/work",
    };
    localStorage.setItem("devyy.ssh.servers", JSON.stringify([server]));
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
        invoke: async (command: string) => {
          if (command === "account_request") return null;
          if (command === "ssh_open_workspace") return path;
          if (command === "read_file")
            return { content: "fn main() {}", modified: "devyy:new" };
          if (["open_workspace", "refresh_workspace"].includes(command))
            return {
              root: path,
              name: server.label,
              remotePath: server.remotePath,
              files: [
                { path: "src", name: "src", directory: true },
                { path: "README.md", name: "README.md", directory: false },
              ],
            };
          if (command === "plugin:event|listen") return 1;
          return [];
        },
      },
    });
  });
  await page.goto("/?playground=1");
  await page
    .getByRole("button", { name: "Remote Explorer", exact: true })
    .click();
  await page
    .getByRole("region", { name: "SSH servers" })
    .getByRole("button", { name: "Build server", exact: true })
    .click();
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "Explorer", exact: true }).click();
  const folder = page.locator('.tree-row[data-folder="true"]').first();
  await expect(folder).toBeVisible({ timeout: 15000 });
  await folder.click({ button: "right" });
  await page.waitForTimeout(500);
  console.log("MENUS:", await page.locator(".context-menu").count());
  console.log("HAS MENU ROLE:", await page.locator('[role="menu"]').count());
});
