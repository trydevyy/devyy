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

import { test, expect } from "@playwright/test";
const mod = process.platform === "darwin" ? "Meta" : "Control";
test("extension icons, native views, trees, commands and sandboxed webviews use the editor bridge", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let serial = 0;
    const callbacks = new Map<number, (value: unknown) => void>();
    const handlers = new Map<string, number>();
    const completed: number[] = [];
    const requests: { method: string; params: Record<string, unknown> }[] = [];
    let cells = [
      {
        id: "initial-cell",
        kind: 2,
        languageId: "python",
        text: "print('notebook')",
      },
    ];
    let savedOrder = cells.map(({ id }) => id).join(",");
    const undoCells: (typeof cells)[] = [];
    const redoCells: (typeof cells)[] = [];
    const emit = (event: string, payload: unknown) =>
      callbacks.get(handlers.get(event)!)?.({ event, id: 1, payload });
    const hostEvent = (event: string, payload: unknown) =>
      emit("extension-host", { event, payload });
    const extension = {
      id: "fixture.runtime",
      name: "Runtime fixture",
      publisher: "fixture",
      version: "1.0.0",
      description: "A working extension runtime",
      hasRuntime: true,
      enabled: true,
      icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjxyZWN0IHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiIgZmlsbD0iI2ZmZiIvPjwvc3ZnPg==",
      contributes: {
        viewsContainers: {
          activitybar: [{ id: "fixture", title: "Fixture tools" }],
        },
        views: { fixture: [{ id: "fixture.tree", name: "Fixture tree" }] },
        commands: [
          { command: "fixture.open", title: "Open fixture panel" },
          { command: "fixture.context", title: "Inspect fixture" },
        ],
        submenus: [{ id: "fixture.more", label: "Fixture actions" }],
        menus: {
          "explorer/context": [
            { command: "fixture.context", when: "resourceExtname == .rs" },
          ],
          "webview/context": [
            { submenu: "fixture.more", when: "webviewSection == chat" },
          ],
          "fixture.more": [{ command: "fixture.context" }],
        },
      },
    };
    Object.assign(window, {
      isTauri: true,
      runtimeRequests: requests,
      runtimeCompleted: completed,
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main" },
        },
        transformCallback: (fn: (value: unknown) => void) => {
          callbacks.set(++serial, fn);
          return serial;
        },
        unregisterCallback: (id: number) => callbacks.delete(id),
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "plugin:event|listen") {
            handlers.set(String(args.event), Number(args.handler));
            return ++serial;
          }
          if (command === "list_extensions") return [extension];
          if (
            command === "list_language_servers" ||
            command === "terminal_profiles"
          )
            return [];
          if (command === "set_appearance") return { material: "solid" };
          if (command === "extension_host_request") {
            const method = String(args.method),
              params = (args.params ?? {}) as Record<string, unknown>;
            requests.push({ method, params });
            if (method === "restart") {
              setTimeout(
                () =>
                  hostEvent("nativeView", {
                    id: "fixture.native",
                    title: "Native controls",
                    extension: extension.id,
                    body: [
                      { type: "text", text: "Drawn with Devyy components" },
                      {
                        type: "button",
                        text: "Open native panel",
                        command: "fixture.open",
                      },
                    ],
                  }),
                20,
              );
              return [{ id: extension.id, status: "idle" }];
            }
            if (method === "tree")
              return params.parent
                ? [
                    {
                      key: "child",
                      label: "Tree child",
                      collapsibleState: 0,
                      command: { command: "fixture.open" },
                    },
                  ]
                : [{ key: "root", label: "Tree root", collapsibleState: 1 }];
            if (method === "command" || method === "treeCommand") {
              hostEvent("webview", {
                id: "fixture.panel",
                title: "Fixture panel",
                viewType: "fixture.preview",
                extension: extension.id,
                enableScripts: true,
                html: `<body data-vscode-context='{"webviewSection":"chat"}'><h2>Fixture panel</h2><input aria-label="Keep state" value="Initial"><button id="ping">Send message</button><button id="burst">Send burst</button><button id="binary">Send binary</button><button id="prompt">Ask for input</button><output id="reply">Ready</output><script>const api=acquireVsCodeApi();document.querySelector('#ping').onclick=()=>api.postMessage({ping:'hello'});document.querySelector('#burst').onclick=()=>{for(let order=0;order<3;order++)api.postMessage({order})};document.querySelector('#binary').onclick=()=>api.postMessage({binary:new Uint8Array([7,9])});document.querySelector('#prompt').onclick=()=>api.postMessage({prompt:true});window.addEventListener('message',event=>{if(event.data?.reply)document.querySelector('#reply').textContent=event.data.reply;if(event.data?.binary)document.body.dataset.binary=String(event.data.binary instanceof Uint8Array&&event.data.binary[1]===9)});try{parent.document.body;document.body.dataset.isolation='unsafe'}catch{document.body.dataset.isolation='sandboxed'}</script></body>`,
              });
              return null;
            }
            if (method === "webviewMessage") {
              const message = params.message as {
                order?: number;
                binary?: unknown;
                prompt?: boolean;
              };
              if (message.order !== undefined) {
                if (message.order === 0)
                  await new Promise((resolve) => setTimeout(resolve, 80));
                completed.push(message.order);
                return null;
              }
              if (message.binary) {
                hostEvent("webviewMessage", {
                  id: "fixture.panel",
                  message: { binary: message.binary },
                });
                return null;
              }
              if (message.prompt) {
                hostEvent("workbenchRequest", {
                  id: "fixture.input",
                  extension: extension.id,
                  method: "inputBox",
                  params: {
                    options: {
                      title: "Choose session name",
                      prompt: "Name your session",
                    },
                  },
                });
                return null;
              }
              hostEvent("webviewMessage", {
                id: "fixture.panel",
                message: { reply: "Message received" },
              });
              return null;
            }
            if (method === "closeWebview") {
              hostEvent("webviewClosed", { id: params.id });
              return null;
            }
            if (method === "notebookEdit") {
              await new Promise((resolve) => setTimeout(resolve, 100));
              for (const { id, text } of params.cells as {
                id: string;
                text: string;
              }[]) {
                const cell = cells.find((item) => item.id === id);
                if (cell) cell.text = text;
              }
              return true;
            }
            if (method === "notebookRun") {
              const { uri, session, id } = params;
              hostEvent("notebookState", {
                uri,
                session,
                id,
                dirty: true,
                running: false,
                outputs: [
                  {
                    mime: "text/html",
                    value:
                      "<table><tr><td>Rendered cell</td></tr></table><script>window.notebookScriptRan = true</script>",
                  },
                  { mime: "text/markdown", value: "**Markdown result**" },
                  { mime: "application/json", value: '{"ok":true}' },
                  {
                    mime: "image/png",
                    value:
                      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=",
                  },
                ],
              });
              return true;
            }
            if (method === "notebookStructure") {
              const { uri, session } = params;
              const edit = params.edit as
                | { kind: "insert"; after?: string; cellKind: number }
                | { kind: "move"; id: string; direction: number }
                | { kind: "undo" | "redo" };
              let id: string | null = null;
              if (edit.kind === "undo" || edit.kind === "redo") {
                const undoing = edit.kind === "undo";
                const next = (undoing ? undoCells : redoCells).pop();
                if (next) {
                  (undoing ? redoCells : undoCells).push(cells);
                  cells = next;
                  id = cells[0]?.id ?? null;
                }
              } else {
                undoCells.push([...cells]);
                redoCells.length = 0;
              }
              if (edit.kind === "insert") {
                id = "inserted-" + cells.length;
                const index = edit.after
                  ? cells.findIndex((cell) => cell.id === edit.after) + 1
                  : cells.length;
                cells.splice(index, 0, {
                  id,
                  kind: edit.cellKind,
                  languageId: edit.cellKind === 1 ? "markdown" : "python",
                  text: "",
                });
              } else if (edit.kind === "move") {
                id = edit.id;
                const index = cells.findIndex((cell) => cell.id === id);
                const [cell] = cells.splice(index, 1);
                cells.splice(index + edit.direction, 0, cell);
              }
              const history = {
                dirty: cells.map(({ id }) => id).join(",") !== savedOrder,
                canUndo: undoCells.length > 0,
                canRedo: redoCells.length > 0,
              };
              hostEvent("notebookStructure", {
                uri,
                session,
                cells,
                ...history,
              });
              return { focusId: id, ...history };
            }
            if (method === "notebookSave") {
              savedOrder = cells.map(({ id }) => id).join(",");
              hostEvent("notebookState", { ...params, dirty: false });
              return true;
            }
            if (method === "fileOperations") {
              const files = params.files as { uri?: string }[];
              if (params.relocate || params.restoration) return files;
              return !files.some(({ uri }) => uri === "file:///missing.txt");
            }
            if (method === "workspaceEditHistory") return true;
          }
          return null;
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?playground=1");
  await page.getByRole("button", { name: "Preferences", exact: true }).click();
  await page
    .getByRole("tab", { name: "Browse Extensions", exact: true })
    .click();
  const settings = page.getByRole("dialog", {
    name: "Preferences",
    exact: true,
  });
  await settings.getByRole("tab", { name: "Installed 1", exact: true }).click();
  await expect(
    settings.getByRole("img", { name: "Runtime fixture icon" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (
          window as unknown as { runtimeRequests: { method: string }[] }
        ).runtimeRequests.filter((request) => request.method === "restart")
          .length,
    ),
  ).toBe(1);
  await page.keyboard.press("Escape");
  const activityButton = page.getByRole("button", {
    name: "Fixture tools",
    exact: true,
  });
  await activityButton.click();
  const icon = activityButton.locator(".extension-activity-mask");
  await expect(icon).toHaveCSS("mask-image", /^url\("data:image\/svg/);
  await expect
    .poll(() =>
      icon.evaluate((mask) => {
        const button = mask.closest("button")!;
        return (
          getComputedStyle(mask).backgroundColor ===
          getComputedStyle(button).color
        );
      }),
    )
    .toBe(true);
  await page.getByRole("treeitem", { name: "Tree root" }).click();
  await page.getByRole("treeitem", { name: "Tree child" }).click();
  const panel = page.getByRole("region", {
    name: "Extension panel",
    exact: true,
  });
  await expect(panel).toBeVisible();
  const frame = page.frameLocator('iframe[title="Fixture panel"]');
  await expect(
    frame.getByRole("heading", { name: "Fixture panel" }),
  ).toBeVisible();
  await expect(frame.locator("body")).toHaveAttribute(
    "data-isolation",
    "sandboxed",
  );
  await frame
    .getByRole("textbox", { name: "Keep state", exact: true })
    .fill("Preserved across shortcuts");
  await frame
    .getByRole("textbox", { name: "Keep state", exact: true })
    .press(`${mod}+p`);
  await expect(
    page.getByRole("dialog", { name: "Go to file", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Search", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    frame.getByRole("textbox", { name: "Keep state", exact: true }),
  ).toHaveValue("Preserved across shortcuts");
  await expect(
    frame.getByRole("textbox", { name: "Keep state", exact: true }),
  ).toBeFocused();
  await frame.getByRole("button", { name: "Send message" }).press("Enter");
  await expect(frame.locator("#reply")).toHaveText("Message received");
  await frame.getByRole("button", { name: "Send burst" }).press("Enter");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { runtimeCompleted: number[] })
            .runtimeCompleted,
      ),
    )
    .toEqual([0, 1, 2]);
  await frame.getByRole("button", { name: "Send binary" }).press("Enter");
  await expect(frame.locator("body")).toHaveAttribute("data-binary", "true");
  await frame.getByRole("button", { name: "Ask for input" }).press("Enter");
  const inputPrompt = page.getByRole("dialog", { name: "Choose session name" });
  await inputPrompt
    .getByRole("textbox", { name: "Choose session name" })
    .fill("My session");
  await inputPrompt
    .getByRole("button", { name: "Confirm", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              runtimeRequests: {
                method: string;
                params: { result: unknown };
              }[];
            }
          ).runtimeRequests
            .filter((r) => r.method === "workbenchResponse")
            .at(-1)?.params.result,
      ),
    )
    .toBe("My session");

  await frame
    .getByRole("textbox", { name: "Keep state" })
    .fill("Preserved state");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "paper";
  });
  await expect(frame.locator("body")).toHaveClass(/vscode-light/);
  await expect(frame.getByRole("textbox", { name: "Keep state" })).toHaveValue(
    "Preserved state",
  );
  expect(await page.locator("iframe").getAttribute("sandbox")).toBe(
    "allow-scripts",
  );
  await expect
    .poll(() =>
      page.evaluate(() => {
        const requests = (
          window as unknown as {
            runtimeRequests: {
              method: string;
              params: Record<string, unknown>;
            }[];
          }
        ).runtimeRequests;
        return requests.filter(({ method }) => method === "editorState").at(-1)
          ?.params;
      }),
    )
    .toMatchObject({
      activeTabKey: "devyy:webview:fixture.panel",
      webviewTabs: [
        {
          key: "devyy:webview:fixture.panel",
          label: "Fixture panel",
          viewType: "fixture.preview",
        },
      ],
    });
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "workbenchRequest",
          payload: {
            id: "fixture.closeTab",
            extension: "fixture.runtime",
            method: "closeTabs",
            params: {
              tabs: ["devyy:webview:fixture.panel"],
              preserveFocus: true,
            },
          },
        },
      }),
    ),
  );
  await expect(panel).toHaveCount(0);
  await page.keyboard.press(`${mod}+Shift+p`);
  await page
    .getByRole("textbox", { name: "Search", exact: true })
    .fill("Open fixture panel");
  const commandResult = page.getByRole("option", {
    name: /Open fixture panel/,
  });
  await expect(
    commandResult.locator("img.extension-activity-icon"),
  ).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await expect(frame.locator("body")).toHaveClass(/vscode-light/);
  await frame
    .getByRole("button", { name: "Send message", exact: true })
    .press("Enter");
  await expect(frame.locator("#reply")).toHaveText("Message received");
  await frame
    .getByRole("heading", { name: "Fixture panel" })
    .dispatchEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 20,
    });
  await page
    .getByRole("menuitem", { name: "Fixture actions", exact: true })
    .click();
  await page
    .getByRole("menuitem", { name: "Inspect fixture", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            runtimeRequests: {
              method: string;
              params: { id?: string; args?: { webviewSection?: string }[] };
            }[];
          }
        ).runtimeRequests.some(
          (r) =>
            r.method === "command" &&
            r.params.id === "fixture.context" &&
            r.params.args?.[0]?.webviewSection === "chat",
        ),
      ),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Explorer", exact: true }).click();
  await page
    .locator('.tree-file[title="src/main.rs"]')
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Inspect fixture", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            runtimeRequests: {
              method: string;
              params: { id?: string; args?: { scheme?: string }[] };
            }[];
          }
        ).runtimeRequests.some(
          (r) =>
            r.method === "command" &&
            r.params.id === "fixture.context" &&
            r.params.args?.[0]?.scheme === "file",
        ),
      ),
    )
    .toBe(true);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "progressStart",
          payload: {
            id: "fixture.progress",
            title: "Index project",
            extension: "fixture.runtime",
            cancellable: true,
          },
        },
      }),
    ),
  );
  const progress = page.getByRole("progressbar", {
    name: "Index project",
    exact: true,
  });
  await expect(progress).toBeVisible();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "progressReport",
          payload: {
            id: "fixture.progress",
            message: "Reading files",
            increment: 35,
          },
        },
      }),
    ),
  );
  await expect(progress).toHaveAttribute("aria-valuenow", "35");
  await page
    .getByRole("button", { name: "Cancel Index project", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            runtimeRequests: { method: string; params: { id?: string } }[];
          }
        ).runtimeRequests.some(
          (request) =>
            request.method === "cancelProgress" &&
            request.params.id === "fixture.progress",
        ),
      ),
    )
    .toBe(true);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: { event: "progressEnd", payload: { id: "fixture.progress" } },
      }),
    ),
  );
  await expect(progress).toHaveCount(0);

  const workbenchRequest = (method: string, params: Record<string, unknown>) =>
    page.evaluate(
      ({ method, params }) => {
        window.dispatchEvent(
          new CustomEvent("devyy-extension-event", {
            detail: {
              event: "workbenchRequest",
              payload: {
                id: "fixture." + method,
                extension: "fixture.runtime",
                method,
                params,
              },
            },
          }),
        );
      },
      { method, params },
    );
  const latestEditorState = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            runtimeRequests: {
              method: string;
              params: Record<string, unknown>;
            }[];
          }
        ).runtimeRequests
          .filter(({ method }) => method === "editorState")
          .at(-1)?.params,
    );
  const notebook = {
    uri: "file:///sample.cells",
    label: "sample.cells",
    notebookType: "fixture.cells",
    session: 11,
    canSave: true,
    runnable: true,
    cells: [
      {
        id: "initial-cell",
        kind: 2,
        languageId: "python",
        text: "print('notebook')",
      },
    ],
  };
  await workbenchRequest("showNotebook", { notebook });
  const notebookEditor = page.getByRole("region", { name: "Notebook editor" });
  const source = notebookEditor.getByRole("textbox", { name: "Cell 1 source" });
  await expect(source).toHaveValue("print('notebook')");
  const notebookKey = "devyy:notebook:" + notebook.uri;
  await expect.poll(latestEditorState).toMatchObject({
    activeTabKey: notebookKey,
    notebookTabs: [
      {
        key: notebookKey,
        uri: notebook.uri,
        notebookType: notebook.notebookType,
      },
    ],
  });
  await source.fill("print('edited')");
  await notebookEditor.getByRole("button", { name: "Run cell" }).click();
  await expect(
    notebookEditor.getByRole("cell", { name: "Rendered cell" }),
  ).toBeVisible();
  await expect(notebookEditor.locator("strong")).toHaveText("Markdown result");
  await expect(
    notebookEditor.getByText('"ok": true', { exact: false }),
  ).toBeVisible();
  await expect(
    notebookEditor.getByRole("img", { name: "Cell output" }),
  ).toHaveAttribute("src", /^data:image\/png/);
  await expect(notebookEditor.locator("script")).toHaveCount(0);
  expect(await page.evaluate(() => "notebookScriptRan" in window)).toBe(false);
  await source.press(`${mod}+s`);
  const operations = () =>
    page.evaluate(() =>
      (
        window as unknown as {
          runtimeRequests: {
            method: string;
            params: Record<string, unknown>;
          }[];
        }
      ).runtimeRequests.filter(({ method }) =>
        ["notebookEdit", "notebookRun", "notebookSave"].includes(method),
      ),
    );
  await expect.poll(operations).toEqual([
    {
      method: "notebookEdit",
      params: {
        uri: notebook.uri,
        session: notebook.session,
        cells: [{ id: "initial-cell", text: "print('edited')" }],
      },
    },
    {
      method: "notebookRun",
      params: {
        uri: notebook.uri,
        session: notebook.session,
        id: "initial-cell",
      },
    },
    {
      method: "notebookSave",
      params: { uri: notebook.uri, session: notebook.session },
    },
  ]);
  await expect.poll(latestEditorState).toMatchObject({
    notebookTabs: [{ key: notebookKey, isDirty: false }],
  });
  await notebookEditor
    .getByRole("button", { name: "Add Markdown cell" })
    .click();
  const second = notebookEditor.getByRole("textbox", { name: "Cell 2 source" });
  await expect(second).toBeFocused();
  await second.fill("# Inserted above");
  await notebookEditor.getByRole("button", { name: "Move cell 2 up" }).click();
  await expect(source).toBeFocused();
  await expect(source).toHaveValue("# Inserted above");
  await expect(second).toHaveValue("print('edited')");
  await expect(
    notebookEditor
      .getByRole("region", { name: "Cell 2" })
      .getByRole("cell", { name: "Rendered cell" }),
  ).toBeVisible();
  await notebookEditor.getByRole("button", { name: "Add code cell" }).click();
  await expect(second).toBeFocused();
  await expect(second).toHaveValue("");
  await expect(
    notebookEditor.getByRole("textbox", { name: "Cell 3 source" }),
  ).toHaveValue("print('edited')");
  const undoCell = notebookEditor.getByRole("button", {
    name: "Undo cell change",
  });
  const redoCell = notebookEditor.getByRole("button", {
    name: "Redo cell change",
  });
  await notebookEditor
    .getByRole("button", { name: "Add code cell" })
    .press(`${mod}+z`);
  await expect(notebookEditor.getByRole("textbox")).toHaveCount(2);
  await expect(source).toHaveValue("# Inserted above");
  await undoCell.click();
  await expect(source).toHaveValue("print('edited')");
  await undoCell.click();
  await expect(notebookEditor.getByRole("textbox")).toHaveCount(1);
  await expect(undoCell).toBeDisabled();
  await expect.poll(latestEditorState).toMatchObject({
    notebookTabs: [{ key: notebookKey, isDirty: false }],
  });
  await redoCell.click();
  await expect(second).toHaveValue("# Inserted above");
  await redoCell.click();
  await expect(source).toHaveValue("# Inserted above");
  await redoCell.click();
  await expect(notebookEditor.getByRole("textbox")).toHaveCount(3);
  await expect(redoCell).toBeDisabled();
  await second.press(`${mod}+s`);
  await expect.poll(latestEditorState).toMatchObject({
    notebookTabs: [{ key: notebookKey, isDirty: false }],
  });
  await workbenchRequest("showDocument", {
    uri: "memory:/mixed.txt",
    text: "original",
  });
  const mixedText = page.locator(
    '.editor-document[data-path="memory:/mixed.txt"] .cm-content',
  );
  await expect(mixedText).toHaveText("original");
  const mixed = {
    notebookTargets: [{ uri: notebook.uri, session: notebook.session }],
    documents: [
      {
        uri: "memory:/mixed.txt",
        textBefore: "original",
        edits: [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 8 },
            },
            newText: "updated",
          },
        ],
      },
    ],
    notebookEdits: [
      {
        uri: notebook.uri,
        session: notebook.session,
        id: "initial-cell",
        textBefore: "stale",
        text: "updated cell",
      },
    ],
  };
  await workbenchRequest("applyEdit", mixed);
  const editResponse = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            runtimeRequests: {
              method: string;
              params: { id?: string; result?: boolean };
            }[];
          }
        ).runtimeRequests
          .filter(
            ({ method, params }) =>
              method === "workbenchResponse" &&
              params.id === "fixture.applyEdit",
          )
          .at(-1)?.params.result,
    );
  await expect.poll(editResponse).toBe(false);
  await expect(mixedText).toHaveText("original");
  mixed.notebookEdits[0].textBefore = "print('edited')";
  const fileCalls = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            runtimeRequests: { method: string }[];
          }
        ).runtimeRequests.filter(({ method }) => method === "fileOperations")
          .length,
    );
  await expect.poll(fileCalls).toBe(0);
  await workbenchRequest("applyEdit", {
    ...mixed,
    files: [{ kind: "delete", uri: "file:///missing.txt" }],
  });
  await expect.poll(fileCalls).toBe(1);
  await expect(mixedText).toHaveText("original");
  await workbenchRequest("applyEdit", {
    ...mixed,
    files: [{ kind: "create", uri: "file:///companion.txt" }],
  });
  await expect.poll(editResponse).toBe(true);
  await expect.poll(fileCalls).toBe(2);
  await expect(mixedText).toHaveText("updated");
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "workspaceHistory",
          payload: { undo: ["memory:/mixed.txt"], redo: [] },
        },
      }),
    ),
  );
  await mixedText.press(`${mod}+z`);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              runtimeRequests: {
                method: string;
                params: Record<string, unknown>;
              }[];
            }
          ).runtimeRequests.find(
            ({ method }) => method === "workspaceEditHistory",
          )?.params,
      ),
    )
    .toEqual({
      direction: "undo",
      uri: "memory:/mixed.txt",
      activeText: "updated",
    });
  await page.getByRole("tab", { name: "sample.cells" }).click();
  await expect(
    notebookEditor.getByRole("textbox", { name: "Cell 3 source" }),
  ).toHaveValue("updated cell");
  await source.press(`${mod}+s`);
  await expect.poll(latestEditorState).toMatchObject({
    notebookTabs: [{ key: notebookKey, isDirty: false }],
  });
  const renamedNotebook = "file:///renamed.cells";
  await workbenchRequest("workspaceResourceOperation", {
    operation: {
      kind: "rename",
      oldUri: notebook.uri,
      newUri: renamedNotebook,
    },
    changes: [{ from: notebook.uri, to: renamedNotebook }],
  });
  await expect(page.getByRole("tab", { name: "renamed.cells" })).toBeVisible();
  await expect(
    notebookEditor.getByRole("textbox", { name: "Cell 3 source" }),
  ).toHaveValue("updated cell");
  await expect.poll(latestEditorState).toMatchObject({
    notebookTabs: [{ key: notebookKey, uri: renamedNotebook }],
  });
  await workbenchRequest("workspaceResourceOperation", {
    operation: {
      kind: "rename",
      oldUri: renamedNotebook,
      newUri: notebook.uri,
    },
    changes: [{ from: renamedNotebook, to: notebook.uri }],
  });
  await expect(page.getByRole("tab", { name: "sample.cells" })).toBeVisible();
  await workbenchRequest("workspaceResourceOperation", {
    operation: { kind: "delete", uri: "memory:/mixed.txt" },
    changes: [{ from: "memory:/mixed.txt" }],
  });
  const deletion = page.getByRole("alertdialog", {
    name: "Discard changes and delete files?",
  });
  await expect(deletion).toBeVisible();
  await deletion.getByRole("button", { name: "Discard and delete" }).click();
  await expect(page.getByRole("tab", { name: "mixed.txt" })).toHaveCount(0);
  await workbenchRequest("workspaceRestoreDocument", {
    restoration: "restore-mixed",
    uri: "memory:/mixed.txt",
    diskText: "original",
    operation: { kind: "create", uri: "memory:/mixed.txt" },
    tab: {
      path: "memory:/mixed.txt",
      index: 0,
      active: false,
      text: "updated",
    },
  });
  await expect(page.getByRole("tab", { name: "mixed.txt" })).toBeVisible();
  await expect(mixedText).toHaveText("updated");
  await expect.poll(latestEditorState).toMatchObject({
    documents: expect.arrayContaining([
      expect.objectContaining({
        uri: "memory:/mixed.txt",
        text: "updated",
        isDirty: true,
      }),
    ]),
  });
  const modified = "file:///modified.cells";
  await workbenchRequest("diff", {
    original: { uri: notebook.uri, text: "old cell" },
    modified: { uri: modified, text: "new cell" },
    notebookType: notebook.notebookType,
    title: "Notebook changes",
  });
  const diff = page.getByRole("tab", { name: "Notebook changes" });
  await expect(diff).toHaveAttribute("aria-selected", "true");
  await expect.poll(latestEditorState).toMatchObject({
    diffTab: {
      original: notebook.uri,
      modified,
      notebookType: notebook.notebookType,
    },
  });
  const { diffTab } = (await latestEditorState()) as {
    diffTab: { key: string };
  };
  await workbenchRequest("closeTabs", { tabs: [diffTab.key] });
  await expect(diff).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "sample.cells" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await workbenchRequest("closeTabs", { tabs: [notebookKey] });
  await expect(page.getByRole("tab", { name: "sample.cells" })).toHaveCount(0);
  await workbenchRequest("showNotebook", {
    notebook: { ...notebook, session: 12 },
  });
  await source.fill("unsaved cell draft");
  await page.evaluate(() =>
    window.dispatchEvent(new Event("devyy-extension-host-reset")),
  );
  await expect(
    page.getByRole("tab", { name: "sample.cells (unsaved draft)" }),
  ).toBeVisible();
  await expect(source).toHaveValue("unsaved cell draft");
  await expect(
    notebookEditor.getByRole("button", { name: "Run cell" }),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});
test("chrome suppresses selection and overscroll while documents, output and controls remain usable", async ({
  page,
}) => {
  await page.goto("/?playground=1");
  const selection = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((element) => getComputedStyle(element).userSelect);
  expect(await selection(".sidebar")).toBe("none");
  expect(await selection(".cm-content")).toBe("text");
  await page.keyboard.press(`${mod}+,`);
  expect(await selection(".settings-modal")).toBe("none");
  const input = page.getByRole("searchbox", { name: "Search settings" });
  await input.fill("font");
  expect(
    await input.evaluate((element) => getComputedStyle(element).userSelect),
  ).toBe("text");
  await page.keyboard.press("Escape");
  await page.locator(".tab").first().click({ button: "right" });
  expect(await selection(".context-menu")).toBe("none");
  await page.keyboard.press("Escape");
  const documentBounds = await page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    viewport: innerHeight,
    overflow: getComputedStyle(document.body).overflow,
    overscroll: getComputedStyle(document.body).overscrollBehavior,
  }));
  expect(documentBounds.height).toBe(documentBounds.viewport);
  expect(documentBounds.overflow).toBe("hidden");
  expect(documentBounds.overscroll).toBe("none");
});
