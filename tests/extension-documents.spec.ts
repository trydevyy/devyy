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

import { test, expect, type Page } from "@playwright/test";
const mod = process.platform === "darwin" ? "Meta" : "Control";
async function fixture(page: Page) {
  await page.addInitScript(() => {
    let serial = 0;
    let hostGeneration = 0;
    window.addEventListener("devyy-extension-host-ready", () => {
      document.documentElement.dataset.fixtureHostGeneration = String(
        ++hostGeneration,
      );
    });
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const opened = new Set<string>();
    const emit = (event: string, payload: Record<string, unknown>) =>
      window.dispatchEvent(
        new CustomEvent("devyy-extension-event", {
          detail: { event, payload },
        }),
      );
    Object.assign(window, {
      isTauri: true,
      apiCalls: calls,
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main" },
        },
        transformCallback: () => ++serial,
        unregisterCallback() {},
        invoke: async (command: string, args: Record<string, unknown> = {}) => {
          if (command === "plugin:event|listen") return ++serial;
          if (command === "set_appearance") return { material: "solid" };
          if (command === "list_extensions")
            return [
              {
                id: "fixture.api",
                name: "API fixture",
                publisher: "fixture",
                version: "1.0.0",
                enabled: true,
                hasRuntime: true,
                contributes: {},
              },
            ];
          if (["terminal_profiles", "list_language_servers"].includes(command))
            return [];
          if (command === "plugin:dialog|open") return "/work/pseudo-test";
          if (["open_workspace", "refresh_workspace"].includes(command))
            return {
              root: "/work/pseudo-test",
              name: "Test",
              files: [{ path: "main.rs", name: "main.rs", directory: false }],
            };
          if (command === "read_file")
            return { content: "fn main() {}", modified: "1" };
          if (command === "git_status")
            return { branch: "main", ahead: 0, behind: 0, changes: [] };
          if (command === "terminal_create") return ++serial;
          if (command === "terminal_pid") return 123;
          if (command === "extension_host_request") {
            const method = String(args.method),
              params = (args.params ?? {}) as Record<string, unknown>;
            calls.push({ method, params });
            if (method === "restart")
              return [{ id: "fixture.api", status: "active" }];
            if (
              method === "pseudoTerminalOpen" &&
              !opened.has(String(params.id))
            ) {
              opened.add(String(params.id));
              queueMicrotask(() =>
                emit("pseudoTerminalOutput", {
                  id: params.id,
                  text: "Extension console ready\r\n",
                }),
              );
            }
            if (method === "pseudoTerminalInput")
              emit("pseudoTerminalOutput", {
                id: params.id,
                text: `echo:${params.text}`,
              });
            if (method === "saveVirtualDocument") return true;
            return null;
          }
          return null;
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    });
  });
  await page.goto("/?playground=1");
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { apiCalls: { method: string }[] }).apiCalls.some(
          (call) => call.method === "restart",
        ),
      ),
    )
    .toBe(true);
}
async function request(
  page: Page,
  method: string,
  params: Record<string, unknown>,
) {
  const id = `request-${Math.random()}`;
  await page.evaluate(
    ({ id, method, params }) =>
      window.dispatchEvent(
        new CustomEvent("devyy-extension-event", {
          detail: {
            event: "workbenchRequest",
            payload: { id, method, params, extension: "fixture.api" },
          },
        }),
      ),
    { id, method, params },
  );
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          (
            window as unknown as {
              apiCalls: { method: string; params: Record<string, unknown> }[];
            }
          ).apiCalls.find(
            (call) =>
              call.method === "workbenchResponse" && call.params.id === id,
          ),
        id,
      ),
    )
    .toBeTruthy();
  const response = await page.evaluate(
    (id) =>
      (
        window as unknown as {
          apiCalls: { method: string; params: Record<string, unknown> }[];
        }
      ).apiCalls.find(
        (call) => call.method === "workbenchResponse" && call.params.id === id,
      )!.params,
    id,
  );
  expect(response.error).toBeUndefined();
  return response.result;
}

test("extension snippets link placeholders across cursors and apply choices and transforms", async ({
  page,
}) => {
  await fixture(page);
  const uri = "memory:/example.ts";
  await request(page, "showDocument", {
    uri,
    text: "one\ntwo",
    languageId: "typescript",
  });
  const editor = page.locator(
    '.editor-document[data-path="memory:/example.ts"] .cm-content',
  );
  const ranges = [0, 1].map((line) => ({
    start: { line, character: 0 },
    end: { line, character: 3 },
  }));
  const insertion = {
    uri,
    textBefore: "one\ntwo",
    ranges,
    template:
      "${1:tag}:$1:${1/(.*)/${1:/upcase}/} ${2|left,right|} ${TM_SELECTED_TEXT} $0",
  };
  expect(
    await request(page, "insertSnippet", { ...insertion, textBefore: "stale" }),
  ).toBe(false);
  const inserted = await request(page, "insertSnippet", insertion);
  expect(inserted).toMatchObject({
    text: "tag:tag:TAG left one \ntag:tag:TAG left two ",
    selections: Array.from({ length: 4 }, () => expect.any(Object)),
  });
  await editor.press("x");
  await expect(editor).toContainText("x:x:TAG left one");
  await expect(editor).toContainText("x:x:TAG left two");
  await editor.press("Tab");
  await expect(editor).toContainText("x:x:X left one");
  await expect(editor).toContainText("x:x:X left two");
  await page.getByLabel("Snippet choice").selectOption("right");
  await expect(editor).toContainText("x:x:X right one");
  await expect(editor).toContainText("x:x:X right two");
  await editor.press("Tab");
  await expect(page.getByLabel("Snippet choice")).toHaveCount(0);
  await editor.press("!");
  await expect(editor).toContainText("right one !");
  await expect(editor).toContainText("right two !");
});

test("adjacent snippet tab stops advance and snippet insertion has its own undo step", async ({
  page,
}) => {
  await fixture(page);
  const uri = "memory:/adjacent.txt";
  await request(page, "showDocument", { uri, text: "  existing" });
  const editor = page.locator(
    '.editor-document[data-path="memory:/adjacent.txt"] .cm-content',
  );
  const position = { line: 0, character: 2 };
  const ranges = [{ start: position, end: position }];
  const inserted = await request(page, "insertSnippet", {
    uri,
    textBefore: "  existing",
    ranges,
    template: "first\nend",
    options: { keepWhitespace: true },
  });
  expect(inserted).toMatchObject({ text: "  first\nendexisting" });
  await editor.press(`${mod}+z`);
  await expect(editor).toHaveText("  existing");
  expect(
    await request(page, "insertSnippet", {
      uri,
      textBefore: "  existing",
      ranges,
      template: "$1$2$0",
    }),
  ).toBeTruthy();
  await editor.press("a");
  await editor.press("Tab");
  await editor.press("b");
  await editor.press("Tab");
  await editor.press("c");
  await expect(editor).toHaveText("  abcexisting");
});

test("nested snippet placeholders can be entered or replaced as a group", async ({
  page,
}) => {
  await fixture(page);
  const uri = "memory:/nested.txt";
  await request(page, "showDocument", { uri, text: "" });
  const editor = page.locator(
    '.editor-document[data-path="memory:/nested.txt"] .cm-content',
  );
  const position = { line: 0, character: 0 };
  expect(
    await request(page, "insertSnippet", {
      uri,
      textBefore: "",
      ranges: [{ start: position, end: position }],
      template: "${1:outer ${2:inner}} ${3:last}$0",
    }),
  ).toBeTruthy();
  await editor.press("Tab");
  await editor.press("x");
  await expect(editor).toHaveText("outer x last");
  await editor.press("Shift+Tab");
  await editor.press("y");
  await expect(editor).toHaveText("y last");
  await editor.press("Tab");
  await editor.press("z");
  await expect(editor).toHaveText("y z");
});

test("extension reveals scroll their split pane without changing selection or focus", async ({
  page,
}) => {
  await fixture(page);
  const uri = "memory:/reveal.txt";
  await request(page, "showDocument", {
    uri,
    text: Array.from({ length: 300 }, (_, index) => `Reveal row ${index}`).join(
      "\n",
    ),
  });
  const left = page.locator(
    '.editor-document[data-path="memory:/reveal.txt"] .cm-content',
  );
  await expect(left).toBeFocused();
  const shown = await request(page, "showDocument", {
    uri: "memory:/focused.txt",
    text: "Focused editor",
    options: {
      viewColumn: -2,
      preserveFocus: true,
      selection: {
        start: { line: 0, character: 1 },
        end: { line: 0, character: 5 },
      },
    },
  });
  expect(shown).toEqual({
    viewColumn: 2,
    selections: [
      { anchor: { line: 0, character: 1 }, active: { line: 0, character: 5 } },
    ],
  });
  await expect(left).toBeFocused();
  const source = page.locator(
    '.editor-document[data-path="memory:/reveal.txt"]',
  );
  const focused = page.locator(
    '.editor-document[data-path="memory:/focused.txt"] .cm-content',
  );
  const scroller = source.locator(".cm-scroller");
  await expect(source).toBeVisible();
  await focused.focus();
  const reveal = (line: number, revealType: number, endLine = line) =>
    request(page, "revealRange", {
      uri,
      revealType,
      range: {
        start: { line, character: 0 },
        end: { line: endLine, character: 6 },
      },
    });
  const scrollTop = () => scroller.evaluate((element) => element.scrollTop);
  const measure = (line: number) =>
    source
      .getByText(`Reveal row ${line}`, { exact: true })
      .evaluate((element) => {
        const viewport = element
          .closest(".cm-scroller")!
          .getBoundingClientRect();
        const row = element.getBoundingClientRect();
        return {
          top: row.top - viewport.top,
          bottom: row.bottom - viewport.top,
          height: viewport.height,
        };
      });
  await reveal(120, 0, 124);
  await expect
    .poll(async () => (await measure(120)).top)
    .toBeGreaterThanOrEqual(0);
  await expect
    .poll(async () => {
      const row = await measure(124);
      return row.bottom <= row.height;
    })
    .toBe(true);

  await reveal(180, 2);
  await expect
    .poll(async () => {
      const row = await measure(180);
      return Math.abs((row.top + row.bottom) / 2 / row.height - 0.5);
    })
    .toBeLessThan(0.15);
  const centered = await scrollTop();
  await reveal(183, 2);
  await expect.poll(scrollTop).toBe(centered);

  await reveal(183, 1);
  await expect.poll(scrollTop).toBeGreaterThan(centered);
  await reveal(210, 3, 220);
  await expect
    .poll(async () => Math.abs((await measure(210)).top))
    .toBeLessThan(8);
  await expect(focused).toBeFocused();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { apiCalls } = window as unknown as {
          apiCalls: {
            method: string;
            params: {
              activeUri?: string;
              documents?: {
                uri: string;
                selections?: { active: { line: number; character: number } }[];
              }[];
            };
          }[];
        };
        const last = apiCalls
          .filter(({ method }) => method === "editorState")
          .at(-1)?.params;
        return {
          active: last?.activeUri,
          cursor: last?.documents?.find(
            ({ uri }) => uri === "memory:/reveal.txt",
          )?.selections?.[0]?.active,
        };
      }),
    )
    .toEqual({
      active: "memory:/focused.txt",
      cursor: { line: 0, character: 0 },
    });

  await request(page, "showDocument", {
    uri: "memory:/standalone.txt",
    text: "Standalone editor",
  });
  await expect(source).toBeHidden();
  await reveal(5, 1);
  await expect(source).toBeHidden();
});

test("extension save edits reach the writer and stale edits preserve the new buffer", async ({
  page,
}) => {
  await fixture(page);
  const uri = "memory:/save.txt";
  await request(page, "showDocument", {
    uri,
    text: "original",
    readOnly: false,
  });
  const editor = page.locator(
    '.editor-document[data-path="memory:/save.txt"] .cm-content',
  );
  await expect(editor).toHaveText("original");
  await page.evaluate(() => {
    const w = window as unknown as {
      releaseSave?: () => void;
      __TAURI_INTERNALS__: {
        invoke(
          command: string,
          args?: Record<string, unknown>,
        ): Promise<unknown>;
      };
    };
    const original = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (command, args) => {
      const result = await original(command, args);
      if (
        command === "extension_host_request" &&
        args?.method === "documentWillSave"
      )
        await new Promise<void>((resolve) => {
          w.releaseSave = resolve;
        });
      return result;
    };
  });
  const records = (method: string) =>
    page.evaluate((method) => {
      const w = window as unknown as {
        apiCalls: { method: string; params: Record<string, unknown> }[];
      };
      return w.apiCalls
        .filter((call) => call.method === method)
        .map((call) => call.params);
    }, method);
  const release = () =>
    page.evaluate(() => {
      const w = window as unknown as { releaseSave?: () => void };
      w.releaseSave?.();
      delete w.releaseSave;
    });
  for (const [index, typed] of ["draft", "another draft"].entries()) {
    await editor.fill(typed);
    await editor.press(`${mod}+s`);
    await expect
      .poll(() => records("documentWillSave"))
      .toHaveLength(index + 1);
    const save = (await records("documentWillSave")).at(-1)!;
    expect(save).toMatchObject({
      uri,
      text: typed,
      reason: 1,
      saveId: expect.any(Number),
    });
    const expected = index ? "newer typing" : "extension draft";
    if (index) await editor.fill(expected);
    const params = {
      saveId: save.saveId,
      documents: [
        {
          uri,
          textBefore: typed,
          edits: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 0 },
              },
              newText: "extension ",
            },
          ],
        },
      ],
    };
    const result = await request(page, "applyEdit", params);
    expect(result).toBe(index === 0);
    await release();
    await expect
      .poll(() => records("saveVirtualDocument"))
      .toHaveLength(index + 1);
    expect((await records("saveVirtualDocument")).at(-1)).toEqual({
      uri,
      text: expected,
    });
    await expect(editor).toHaveText(expected);
    params.documents[0].textBefore = expected;
    expect(await request(page, "applyEdit", params)).toBe(false);
    await expect(editor).toHaveText(expected);
  }
});

test("local Explorer file actions publish extension lifecycle events", async ({
  page,
}) => {
  await fixture(page);
  await page.evaluate(() => {
    const w = window as unknown as {
      __TAURI_INTERNALS__: {
        invoke: (
          command: string,
          args?: Record<string, unknown>,
        ) => Promise<unknown>;
      };
    };
    const original = w.__TAURI_INTERNALS__.invoke;
    const files = new Set(["main.rs"]);
    w.__TAURI_INTERNALS__.invoke = async (command, args) => {
      if (command === "create_file") files.add(String(args?.path));
      if (command === "rename_file") {
        files.delete(String(args?.path));
        files.add(String(args?.newPath));
      }
      if (command === "delete_file") files.delete(String(args?.path));
      if (command === "open_workspace" || command === "refresh_workspace")
        return {
          root: "/work/pseudo-test",
          name: "Test",
          files: [...files].map((path) => ({
            path,
            name: path,
            directory: false,
          })),
        };
      return original(command, args);
    };
  });
  await page
    .getByRole("tabpanel", { name: "terminal", exact: true })
    .getByRole("button", { name: "Open a folder", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Choose workspace" }),
  ).toContainText("Test");
  await page.getByRole("button", { name: "New file", exact: true }).click();
  await page.getByRole("textbox", { name: "Value" }).fill("created file.txt");
  await page.getByRole("button", { name: "Create file", exact: true }).click();
  await page
    .getByRole("button", { name: "created file.txt", exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  await page.getByRole("textbox", { name: "Value" }).fill("renamed.txt");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await page
    .getByRole("button", { name: "renamed.txt", exact: true })
    .click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "Delete file", exact: true })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete file", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { apiCalls } = window as unknown as {
          apiCalls: { method: string; params: Record<string, unknown> }[];
        };
        return apiCalls
          .filter(({ method }) => method === "workspaceFileChanges")
          .map(({ params }) => params);
      }),
    )
    .toEqual([
      { created: ["file:///work/pseudo-test/created%20file.txt"] },
      {
        renamed: [
          {
            oldUri: "file:///work/pseudo-test/created%20file.txt",
            newUri: "file:///work/pseudo-test/renamed.txt",
          },
        ],
      },
      { deleted: ["file:///work/pseudo-test/renamed.txt"] },
    ]);
});

test("virtual documents refresh read-only content and writable providers keep language and multi-cursor edits", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await fixture(page);
  await request(page, "showDocument", {
    uri: "live:/overview",
    text: "# First version",
    readOnly: true,
    languageId: "markdown",
  });
  const readonly = page.locator(
    '.editor-document[data-path="live:/overview"] .cm-content',
  );
  await expect(readonly).toHaveText("# First version");
  await readonly.focus();
  await page.keyboard.press("x");
  await expect(readonly).toHaveText("# First version");
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "documentContent",
          payload: {
            uri: "live:/overview",
            text: "# Updated content",
            readOnly: true,
          },
        },
      }),
    ),
  );
  await expect(readonly).toHaveText("# Updated content");
  await request(page, "showDocument", {
    uri: "memory:/scratch",
    text: "one\ntwo",
    languageId: "typescript",
    readOnly: false,
    options: { viewColumn: -2 },
  });
  const content = page.locator(
    '.editor-document[data-path="memory:/scratch"] .cm-content',
  );
  await expect(page.locator(".editor-document.visible")).toHaveCount(2);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const calls = (
          window as unknown as {
            apiCalls: {
              method: string;
              params: {
                documents?: {
                  uri: string;
                  languageId: string;
                  visible: boolean;
                  viewColumn: number;
                  tabColumn: number;
                  options: { tabSize: number; insertSpaces: boolean };
                }[];
              };
            }[];
          }
        ).apiCalls;
        return calls
          .filter((call) => call.method === "editorState")
          .at(-1)
          ?.params.documents?.map(
            ({ uri, languageId, visible, viewColumn, tabColumn, options }) => ({
              uri,
              languageId,
              visible,
              viewColumn,
              tabColumn,
              tabSize: options?.tabSize,
              insertSpaces: options?.insertSpaces,
            }),
          );
      }),
    )
    .toEqual([
      {
        uri: "live:/overview",
        languageId: "markdown",
        visible: true,
        viewColumn: 1,
        tabColumn: 1,
        tabSize: 4,
        insertSpaces: true,
      },
      {
        uri: "memory:/scratch",
        languageId: "typescript",
        visible: true,
        viewColumn: 2,
        tabColumn: 2,
        tabSize: 4,
        insertSpaces: true,
      },
    ]);
  await request(page, "setSelections", {
    uri: "memory:/scratch",
    selections: [
      { anchor: { line: 0, character: 0 }, active: { line: 0, character: 0 } },
      { anchor: { line: 1, character: 0 }, active: { line: 1, character: 0 } },
    ],
  });
  const selectionKind = () =>
    page.evaluate(() => {
      const { apiCalls } = window as unknown as {
        apiCalls: {
          method: string;
          params: { documents?: { uri: string; selectionKind?: number }[] };
        }[];
      };
      return apiCalls
        .filter(({ method }) => method === "editorState")
        .at(-1)
        ?.params.documents?.find(({ uri }) => uri === "memory:/scratch")
        ?.selectionKind;
    });
  await expect.poll(selectionKind).toBe(3);
  await content.press("x");
  await expect.poll(selectionKind).toBe(1);
  await expect(content).toContainText("xone");
  await expect(content).toContainText("xtwo");
  const transactions = () =>
    page.evaluate(() => {
      const { apiCalls } = window as unknown as {
        apiCalls: {
          method: string;
          params: {
            documents?: {
              uri: string;
              incremental?: { transactions: unknown[] };
            }[];
          };
        }[];
      };
      return apiCalls
        .filter(({ method }) => method === "editorState")
        .flatMap(({ params }) => params.documents ?? [])
        .filter(({ uri }) => uri === "memory:/scratch")
        .flatMap(({ incremental }) => incremental?.transactions ?? []);
    });
  await expect.poll(transactions).toContainEqual({
    changes: [
      { from: 0, to: 0, text: "x" },
      { from: 4, to: 4, text: "x" },
    ],
  });
  await content.press(`${mod}+z`);
  await expect(content).toHaveText("onetwo");
  await expect.poll(transactions).toContainEqual({
    reason: 1,
    changes: [
      { from: 0, to: 1, text: "" },
      { from: 5, to: 6, text: "" },
    ],
  });
  await content.press(`${mod}+Shift+z`);
  await expect(content).toHaveText("xonextwo");
  await expect.poll(transactions).toContainEqual({
    reason: 2,
    changes: [
      { from: 0, to: 0, text: "x" },
      { from: 4, to: 4, text: "x" },
    ],
  });
  await page.keyboard.press(`${mod}+s`);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              apiCalls: { method: string; params: Record<string, unknown> }[];
            }
          ).apiCalls.find((call) => call.method === "saveVirtualDocument")
            ?.params,
      ),
    )
    .toEqual({ uri: "memory:/scratch", text: "xone\nxtwo" });
  expect(errors).toEqual([]);
});

test("extension pseudoterminals render without a project, relay input/resize, rename, and dispose", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await fixture(page);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "terminalCreate",
          payload: {
            id: "fixture.pty",
            options: { name: "Extension console", pseudoterminal: true },
          },
        },
      }),
    ),
  );
  await page
    .getByRole("tab", { name: "Extension console", exact: true })
    .click();
  const terminal = page.locator(".terminal-instance.visible");
  await expect(terminal.locator(".xterm-screen")).toContainText(
    "Extension console ready",
  );
  await terminal.locator("textarea").press("a");
  await expect(terminal.locator(".xterm-screen")).toContainText("echo:a");
  await page
    .getByRole("button", { name: "Toggle sidebar", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { apiCalls: { method: string }[] }).apiCalls.some(
          (call) => call.method === "pseudoTerminalResize",
        ),
      ),
    )
    .toBe(true);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "terminalName",
          payload: { id: "fixture.pty", name: "Build console" },
        },
      }),
    ),
  );
  await expect(
    page.getByRole("tab", { name: "Build console", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Close Build console", exact: true })
    .click();
  await expect(
    page.getByRole("tab", { name: "Build console", exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            apiCalls: { method: string; params: Record<string, unknown> }[];
          }
        ).apiCalls.some(
          (call) =>
            call.method === "terminalState" &&
            call.params.id === "fixture.pty" &&
            call.params.closed === true &&
            call.params.reason === 3,
        ),
      ),
    )
    .toBe(true);
  expect(errors).toEqual([]);
});

test("native extension terminals survive renderer initialization and close only on disposal", async ({
  page,
}) => {
  await fixture(page);
  const hostGeneration = () =>
    page
      .locator("html")
      .evaluate((element) =>
        Number(element.dataset.fixtureHostGeneration ?? "0"),
      );
  await expect.poll(hostGeneration).toBeGreaterThan(0);
  const initialHost = await hostGeneration();
  await page.locator(".project-title").click();
  await page
    .getByRole("button", { name: "Open another folder…", exact: true })
    .click();
  await expect(
    page.getByRole("tab", { name: "main.rs", exact: true }),
  ).toBeVisible();
  await expect.poll(hostGeneration).toBeGreaterThan(initialHost);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("devyy-extension-event", {
        detail: {
          event: "terminalCreate",
          payload: {
            id: "fixture.native-terminal",
            options: { name: "Native extension shell" },
          },
        },
      }),
    ),
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            apiCalls: { method: string; params: Record<string, unknown> }[];
          }
        ).apiCalls.some(
          (call) =>
            call.method === "terminalState" &&
            call.params.id === "fixture.native-terminal" &&
            call.params.pid === 123,
        ),
      ),
    )
    .toBe(true);
  expect(
    await page.evaluate(() =>
      (
        window as unknown as {
          apiCalls: { method: string; params: Record<string, unknown> }[];
        }
      ).apiCalls.some(
        (call) =>
          call.method === "terminalState" &&
          call.params.id === "fixture.native-terminal" &&
          call.params.closed,
      ),
    ),
  ).toBe(false);
  await page
    .getByRole("button", { name: "Close Native extension shell", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {
            apiCalls: { method: string; params: Record<string, unknown> }[];
          }
        ).apiCalls.some(
          (call) =>
            call.method === "terminalState" &&
            call.params.id === "fixture.native-terminal" &&
            call.params.closed === true &&
            call.params.reason === 3,
        ),
      ),
    )
    .toBe(true);
});
