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

test("the SSH sign-in dialog shows only the selected credentials", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "devyy.ssh.servers",
      JSON.stringify([
        {
          id: "server",
          label: "Build server",
          host: "server.example.test",
          user: "dev",
          sshPort: 22,
          localPort: 3000,
          remotePort: 3000,
          remotePath: "/work",
        },
      ]),
    );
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
          if (command === "ssh_auth_options")
            return {
              host: "server.example.test",
              user: "dev",
              sshPort: 22,
              preferred: "key",
              available: ["key", "password"],
              identityFile: "/home/dev/.ssh/id_ed25519",
              keyEncrypted: false,
              agentAvailable: false,
              agentIdentities: 0,
              summary:
                "Devyy will sign in with your private key. No password or passphrase is needed.",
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
  const ssh = page.getByRole("region", { name: "SSH servers" });
  await expect(
    ssh.getByRole("button", { name: "Build server", exact: true }),
  ).toBeVisible();

  await ssh
    .getByRole("button", { name: "Actions for Build server" })
    .press("Enter");
  await page
    .getByRole("dialog", { name: "Actions for Build server" })
    .getByRole("button", { name: "Sign in" })
    .click();

  const dialog = page.getByRole("dialog", { name: "Sign in to SSH" });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("radio", { name: "Private key" }),
  ).toBeChecked();
  await expect(
    dialog.getByRole("button", { name: "Choose key" }),
  ).toBeVisible();
  await expect(dialog.getByLabel("Account password")).toHaveCount(0);
  await dialog.getByRole("radio", { name: "Password" }).check();
  await expect(dialog.getByLabel("Account password")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Choose key" })).toHaveCount(
    0,
  );
  await expect(dialog.getByLabel("Key passphrase")).toHaveCount(0);
  await dialog.getByRole("radio", { name: "Private key" }).check();
  await expect(dialog.getByLabel("Account password")).toHaveCount(0);
});

test("the SSH server dialog offers the discovered sign-in methods", async ({
  page,
}) => {
  await page.addInitScript(() => {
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
          if (command === "ssh_auth_options")
            return {
              host: "server.example.test",
              user: "dev",
              sshPort: 22,
              preferred: "encryptedKey",
              available: ["encryptedKey", "password"],
              identityFile: "/home/dev/.ssh/id_ed25519",
              keyEncrypted: true,
              agentAvailable: false,
              agentIdentities: 0,
              summary:
                "Your private key is protected by a passphrase. Enter it once to unlock the key.",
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
  const ssh = page.getByRole("region", { name: "SSH servers" });
  await ssh.getByRole("button", { name: "Add host", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add SSH server" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Host", { exact: true }).fill("server.example.test");
  await dialog.getByLabel("Username").fill("dev");
  await dialog.getByLabel("Username").blur();
  await expect(dialog).toContainText(
    "Your private key is protected by a passphrase",
  );
});

test("the folder history keeps remote workspaces next to local folders", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "devyy.recent",
      JSON.stringify([
        {
          path: "/srv/app",
          serverId: "server",
          remotePath: "/srv/app",
          label: "Build server",
        },
        { path: "/work/local" },
      ]),
    );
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
          if (command === "plugin:event|listen") return 1;
          return [];
        },
      },
    });
  });
  await page.goto("/");
  const recent = page.getByRole("region", { name: "Recent projects" });
  await expect(recent).toBeVisible();
  await expect(
    recent.getByRole("button", { name: /Build server/ }),
  ).toBeVisible();
  await expect(
    recent.getByRole("button", { name: /SSH · \/srv\/app/ }),
  ).toBeVisible();
  await expect(
    recent.getByRole("button", { name: /\/work\/local/ }),
  ).toBeVisible();
});

test("a folder in a remote workspace can become the SSH project folder", async ({
  page,
}) => {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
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
        invoke: async (command: string, args: Record<string, unknown>) => {
          (window as unknown as { sshCalls: unknown[] }).sshCalls?.push({
            command,
            args,
          });
          if (command === "account_request") return null;
          if (command === "ssh_auth_options")
            return {
              host: server.host,
              user: server.user,
              sshPort: server.sshPort,
              preferred: "key",
              available: ["key", "password"],
              identityFile: "/home/dev/.ssh/id_ed25519",
              keyEncrypted: false,
              agentAvailable: false,
              agentIdentities: 0,
              summary: "Devyy will sign in with your private key.",
            };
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
    (window as unknown as { sshCalls: unknown[] }).sshCalls = [];
  });
  await page.goto("/?playground=1");
  await page
    .getByRole("button", { name: "Remote Explorer", exact: true })
    .click();
  const ssh = page.getByRole("region", { name: "SSH servers" });
  await ssh.getByRole("button", { name: "Build server", exact: true }).click();
  // The workspace is open over SSH now.
  await page.getByRole("button", { name: "Explorer", exact: true }).click();
  const folder = page.locator('.tree-row[data-folder="true"]').first();
  await expect(folder).toBeVisible({ timeout: 15000 });
  await folder.click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: "Set as SSH project folder" }),
  ).toBeVisible();
});
