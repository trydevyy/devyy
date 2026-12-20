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

import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { createServer } from "node:net";
const hostPath = path.resolve("src-tauri/extension-host/host.cjs");
async function fixture(t, workbench, isolatedDiscord = false) {
  const root = await mkdtemp(path.join(tmpdir(), "devyy-host-"));
  const child = spawn(process.execPath, [hostPath], {
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      ...(isolatedDiscord ? { XDG_RUNTIME_DIR: root } : {}),
      CODEX_HOME: path.join(root, "codex"),
      CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    },
  });
  const pending = new Map(),
    events = [];
  const secrets = new Map();
  let serial = 0;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const value = JSON.parse(line);
    if (value.id) {
      pending.get(value.id)?.(value);
      pending.delete(value.id);
    } else {
      events.push(value);
      if (
        value.event === "workbenchRequest" &&
        ["languageClientStart", "languageClientStop"].includes(
          value.payload.method,
        )
      )
        child.stdin.write(
          JSON.stringify({
            id: ++serial,
            method: "workbenchResponse",
            params: { id: value.payload.id, result: true },
          }) + "\n",
        );
      if (
        value.event === "workbenchRequest" &&
        ([
          "languageClientRequest",
          "showNotebook",
          "diff",
          "closeTabs",
        ].includes(value.payload.method) ||
          (value.payload.method === "applyEdit" &&
            value.payload.params.saveId !== undefined)) &&
        workbench
      ) {
        Promise.resolve(workbench(value.payload)).then((result) =>
          child.stdin.write(
            JSON.stringify({
              id: ++serial,
              method: "workbenchResponse",
              params: { id: value.payload.id, result },
            }) + "\n",
          ),
        );
      }
      if (
        value.event === "workbenchRequest" &&
        ["secretGet", "secretStore", "secretDelete"].includes(
          value.payload.method,
        )
      ) {
        const { method, extension, params } = value.payload,
          key = extension + ":" + params.key;
        if (method === "secretStore") secrets.set(key, params.value);
        if (method === "secretDelete") secrets.delete(key);
        child.stdin.write(
          JSON.stringify({
            id: ++serial,
            method: "workbenchResponse",
            params: {
              id: value.payload.id,
              result:
                method === "secretGet" ? (secrets.get(key) ?? null) : null,
            },
          }) + "\n",
        );
      }
    }
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  t.after(async () => {
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    } else child.kill();
    await rm(root, { recursive: true, force: true });
    assert.equal(stderr, "");
  });
  const request = async (method, params = {}) => {
    const id = ++serial;
    const response = new Promise((resolve) => pending.set(id, resolve));
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    const value = await response;
    if (value.error) throw new Error(value.error);
    return value.result;
  };
  const extension = async (name, manifest, source) => {
    const directory = path.join(root, name);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({
        publisher: "test",
        name,
        version: "1.0.0",
        main: "extension.cjs",
        ...manifest,
      }),
    );
    await writeFile(path.join(directory, "extension.cjs"), source);
    return { id: "test." + name, installPath: directory };
  };
  return { root, request, events, extension };
}
async function waitForHostEvent(f, predicate, after = 0) {
  for (let i = 0; i < 400; i++) {
    const event = f.events.slice(after).find(predicate);
    if (event) return event.payload;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Expected extension-host event did not arrive");
}
test(
  "live QuickPick preserves identities, events, sessions and changing item lists",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "live-picker",
      { activationEvents: ["onStartupFinished"] },
      `
    const v = require('vscode'); let q, seen = [], first, second, action;
    exports.activate = () => {
      v.commands.registerCommand('pick.open', () => {
        q = v.window.createQuickPick();
        action = { iconPath: new v.ThemeIcon('trash'), tooltip: 'Remove entry' };
        first = { label: 'One', payload: { number: 1 }, buttons: [action] }; second = { label: 'Two' };
        q.title = 'Select repositories'; q.step = 1; q.totalSteps = 2;
        q.canSelectMany = true; q.items = [{ label: 'Recent', kind: v.QuickPickItemKind.Separator }, first, second];
        q.buttons = [v.QuickInputButtons.Back];
        q.onDidChangeValue(value => { seen.push(['value', value]); q.placeholder = 'Search ' + value; });
        q.onDidChangeActive(items => seen.push(['active', items[0] === second]));
        q.onDidChangeSelection(items => seen.push(['selection', items[0] === first]));
        q.onDidTriggerButton(button => seen.push(['back', button === v.QuickInputButtons.Back]));
        q.onDidTriggerItemButton(e => seen.push(['itemButton', e.item === first, e.button === action]));
        q.onDidAccept(() => { seen.push(['accept', q.selectedItems[0] === first]); q.title = 'Still open'; });
        q.onDidHide(() => seen.push(['hide'])); q.show();
      });
      v.commands.registerCommand('pick.inspect', () => ({ seen, selected: q.selectedItems.map(i => i.label), active: q.activeItems.map(i => i.label), value: q.value }));
      v.commands.registerCommand('pick.replace', () => { q.items = [second]; });
      v.commands.registerCommand('pick.lock', () => { q.enabled = false; });
      v.commands.registerCommand('pick.show', () => { q.enabled = true; q.show(); });
      v.commands.registerCommand('pick.dispose', () => { q.dispose(); q.dispose(); });
    };
  `,
    );
    await f.request("initialize", { storageRoot: f.root, extensions: [ext] });
    await f.request("command", { id: "pick.open" });
    const state = await waitForHostEvent(f, (e) => e.event === "quickInput");
    assert.equal(state.title, "Select repositories");
    assert.equal(state.buttons[0].back, true);
    const send = (kind, extra = {}, snapshot = state) =>
      f.request("quickInputEvent", { ...snapshot, kind, ...extra });
    await send("value", { value: "repo" });
    await send("active", { indices: [2] });
    await send("selection", { indices: [1, 1, 0] });
    await send("button", { index: 0 });
    await send("itemButton", { index: 1, button: 0 });
    await send("accept");
    const inspection = await f.request("command", { id: "pick.inspect" });
    assert.deepEqual(inspection.selected, ["One"]);
    assert.equal(inspection.value, "repo");
    for (const expected of [
      ["value", "repo"],
      ["active", true],
      ["selection", true],
      ["back", true],
      ["itemButton", true, true],
      ["accept", true],
    ])
      assert.ok(
        inspection.seen.some(
          (event) => JSON.stringify(event) === JSON.stringify(expected),
        ),
        JSON.stringify(expected),
      );
    assert.ok(!f.events.some((e) => e.event === "quickInputHidden"));
    let after = f.events.length;
    await f.request("command", { id: "pick.replace" });
    const replaced = await waitForHostEvent(
      f,
      (e) => e.event === "quickInput",
      after,
    );
    assert.deepEqual(replaced.selectedItems, []);
    assert.deepEqual(replaced.activeItems, [0]);
    assert.equal(
      await send("selection", { indices: [1] }),
      false,
      "old item indexes are rejected",
    );
    assert.equal(await send("accept"), false);
    await f.request("command", { id: "pick.lock" });
    assert.equal(await send("accept", {}, replaced), false);
    assert.equal(await send("value", { value: "ignored" }, replaced), false);
    await send("hide", {}, replaced);
    after = f.events.length;
    await f.request("command", { id: "pick.show" });
    const reopened = await waitForHostEvent(
      f,
      (e) => e.event === "quickInput",
      after,
    );
    assert.ok(reopened.session > state.session);
    assert.equal(
      await send("hide"),
      false,
      "old session cannot dismiss a reopened input",
    );
    await f.request("command", { id: "pick.dispose" });
    assert.equal(await send("accept", {}, reopened), false);
    const final = await f.request("command", { id: "pick.inspect" });
    assert.equal(final.seen.filter((e) => e[0] === "hide").length, 2);
  },
);
test(
  "InputBox objects support validation, Back, replacement and one-time disposal",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "live-input",
      { activationEvents: ["onStartupFinished"] },
      `
    const v = require('vscode'); let input, seen = [];
    exports.activate = () => {
      v.commands.registerCommand('input.open', () => {
        input = v.window.createInputBox(); input.title = 'Access token'; input.password = true; input.value = 'initial'; input.valueSelection = [1, 4];
        input.buttons = [v.QuickInputButtons.Back];
        input.validationMessage = { message: 'Invalid token', severity: v.InputBoxValidationSeverity.Error };
        input.onDidChangeValue(value => seen.push(value));
        input.onDidAccept(() => seen.push('accepted:' + input.value));
        input.onDidHide(() => seen.push('hidden'));
        input.onDidTriggerButton(button => { if (button === v.QuickInputButtons.Back) input.hide(); });
        input.show();
      });
      v.commands.registerCommand('input.warning', () => { input.validationMessage = { message: 'Check token', severity: v.InputBoxValidationSeverity.Warning }; });
      v.commands.registerCommand('input.assign', () => { input.value = 'assigned'; });
      v.commands.registerCommand('input.replace', () => { const q = v.window.createQuickPick(); q.title = 'Next step'; q.show(); });
      v.commands.registerCommand('input.inspect', () => seen);
    };
  `,
    );
    await f.request("initialize", { storageRoot: f.root, extensions: [ext] });
    await f.request("command", { id: "input.open" });
    const state = await waitForHostEvent(f, (e) => e.event === "quickInput");
    assert.equal(state.password, true);
    assert.deepEqual(state.valueSelection, [1, 4]);
    assert.equal(
      await f.request("quickInputEvent", { ...state, kind: "accept" }),
      false,
    );
    await f.request("command", { id: "input.warning" });
    await f.request("quickInputEvent", {
      ...state,
      kind: "value",
      value: "new",
    });
    await f.request("quickInputEvent", { ...state, kind: "accept" });
    const after = f.events.length;
    await f.request("command", { id: "input.assign" });
    const assigned = await waitForHostEvent(
      f,
      (e) => e.event === "quickInput",
      after,
    );
    assert.equal(
      await f.request("quickInputEvent", {
        ...state,
        kind: "value",
        value: "stale",
      }),
      false,
    );
    assert.equal(assigned.value, "assigned");
    await f.request("command", { id: "input.replace" });
    assert.deepEqual(await f.request("command", { id: "input.inspect" }), [
      "new",
      "accepted:new",
      "assigned",
      "hidden",
    ]);
    assert.equal(
      await f.request("quickInputEvent", {
        ...assigned,
        kind: "button",
        index: 0,
      }),
      false,
    );
  },
);
test(
  "convenience prompts preserve results and validate in place without stale async errors",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "prompt-validation",
      { activationEvents: ["onStartupFinished"] },
      `
    const v = require('vscode'); let release, cancel, seen = [];
    exports.activate = () => {
      v.commands.registerCommand('prompt.input', () => v.window.showInputBox({ title: 'Project name', value: 'initial', validateInput: value => value === 'slow' ? new Promise(resolve => release = () => resolve('Old error')) : value === 'bad' ? 'Choose another name' : { message: 'Available', severity: v.InputBoxValidationSeverity.Info } }));
      v.commands.registerCommand('prompt.release', () => release());
      v.commands.registerCommand('prompt.pick', async () => { const a = { label: 'One', picked: true }, b = { label: 'Two' }; const result = await v.window.showQuickPick(Promise.resolve([a, b]), { canPickMany: true, onDidSelectItem: item => seen.push(item === b) }); return { identity: result?.[0] === a, seen }; });
      v.commands.registerCommand('prompt.pending', () => { cancel = new v.CancellationTokenSource(); return v.window.showQuickPick(new Promise(() => {}), {}, cancel.token).then(value => value === undefined); });
      v.commands.registerCommand('prompt.cancel', () => cancel.cancel());
      v.commands.registerCommand('prompt.failure', () => v.window.showQuickPick(Promise.reject(Error('Cannot load choices'))));
      v.commands.registerCommand('prompt.validationFailure', () => v.window.showInputBox({ validateInput: () => Promise.reject(Error('Cannot validate')) }));
    };
  `,
    );
    await f.request("initialize", { storageRoot: f.root, extensions: [ext] });
    const job = f.request("command", { id: "prompt.input" });
    const state = await waitForHostEvent(
      f,
      (e) =>
        e.event === "quickInput" &&
        e.payload.title === "Project name" &&
        !e.payload.busy,
    );
    let after = f.events.length;
    await f.request("quickInputEvent", {
      ...state,
      kind: "value",
      value: "bad",
    });
    await waitForHostEvent(
      f,
      (e) =>
        e.event === "quickInput" &&
        e.payload.validationMessage === "Choose another name",
      after,
    );
    assert.equal(
      await f.request("quickInputEvent", { ...state, kind: "accept" }),
      false,
    );
    await f.request("quickInputEvent", {
      ...state,
      kind: "value",
      value: "slow",
    });
    after = f.events.length;
    await f.request("quickInputEvent", {
      ...state,
      kind: "value",
      value: "good",
    });
    await waitForHostEvent(
      f,
      (e) =>
        e.event === "quickInput" &&
        e.payload.value === "good" &&
        !e.payload.busy,
      after,
    );
    await f.request("command", { id: "prompt.release" });
    assert.ok(
      !f.events.some(
        (e) =>
          e.event === "quickInput" &&
          e.payload.validationMessage === "Old error",
      ),
    );
    await f.request("quickInputEvent", { ...state, kind: "accept" });
    assert.equal(await job, "good");
    after = f.events.length;
    const pick = f.request("command", { id: "prompt.pick" });
    const picker = await waitForHostEvent(
      f,
      (e) =>
        e.event === "quickInput" &&
        e.payload.kind === "pick" &&
        !e.payload.busy,
      after,
    );
    await f.request("quickInputEvent", {
      ...picker,
      kind: "active",
      indices: [1],
    });
    await f.request("quickInputEvent", { ...picker, kind: "accept" });
    assert.deepEqual(await pick, { identity: true, seen: [false, true] });
    after = f.events.length;
    const pending = f.request("command", { id: "prompt.pending" });
    const loading = await waitForHostEvent(
      f,
      (e) => e.event === "quickInput" && e.payload.busy,
      after,
    );
    await f.request("command", { id: "prompt.cancel" });
    assert.equal(
      await pending,
      true,
      "cancellation does not wait for promised items",
    );
    assert.ok(
      f.events.some(
        (e) => e.event === "quickInputHidden" && e.payload.id === loading.id,
      ),
    );
    await assert.rejects(
      f.request("command", { id: "prompt.failure" }),
      /Cannot load choices/,
    );
    await assert.rejects(
      f.request("command", { id: "prompt.validationFailure" }),
      /Cannot validate/,
    );
  },
);
test(
  "extension progress reports, cancellation closes pending prompts, and cleanup preserves results and errors",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "progress",
      { activationEvents: ["onStartupFinished"] },
      `
    const v = require('vscode'); let release;
    exports.activate = () => {
      v.commands.registerCommand('progress.cancel', () => v.window.withProgress({ title: 'Index project', location: v.ProgressLocation.Notification, cancellable: true }, async (progress, token) => {
        let count = 0; token.onCancellationRequested(() => count++);
        progress.report({ message: 'Reading files', increment: 25 });
        const value = await v.window.showInputBox({ title: 'Index options' }, token);
        return { cancelled: token.isCancellationRequested, dismissed: value === undefined, count };
      }));
      v.commands.registerCommand('progress.fixed', () => v.window.withProgress({ title: 'Window task', location: v.ProgressLocation.Window, cancellable: true }, () => new Promise(resolve => release = resolve)));
      v.commands.registerCommand('progress.release', () => release('complete'));
      v.commands.registerCommand('progress.error', () => v.window.withProgress({ title: 'Fails', location: v.ProgressLocation.Notification }, () => { throw Error('task failed'); }));
      v.commands.registerCommand('progress.tokens', () => { const parent = new v.CancellationTokenSource(); const child = new v.CancellationTokenSource(parent.token); let count = 0; child.token.onCancellationRequested(() => count++); parent.cancel(); parent.cancel(); child.dispose(true); parent.dispose(); return { count, cancelled: child.token.isCancellationRequested }; });
    };
  `,
    );
    await f.request("initialize", { storageRoot: f.root, extensions: [ext] });
    const waitFor = async (predicate) => {
      for (let i = 0; i < 200; i++) {
        const event = f.events.find(predicate);
        if (event) return event.payload;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw Error("No expected progress event");
    };
    const job = f.request("command", { id: "progress.cancel" });
    const task = await waitFor((event) => event.event === "progressStart");
    const prompt = await waitFor(
      (event) => event.event === "quickInput" && event.payload.kind === "input",
    );
    assert.equal(task.cancellable, true);
    assert.equal(await f.request("cancelProgress", { id: task.id }), true);
    assert.deepEqual(await job, { cancelled: true, dismissed: true, count: 1 });
    assert.ok(
      f.events.some(
        (event) =>
          event.event === "quickInputHidden" && event.payload.id === prompt.id,
      ),
    );
    assert.ok(
      f.events.some(
        (event) =>
          event.event === "progressReport" && event.payload.increment === 25,
      ),
    );
    assert.ok(
      f.events.some(
        (event) =>
          event.event === "progressEnd" && event.payload.id === task.id,
      ),
    );
    assert.equal(await f.request("cancelProgress", { id: task.id }), false);
    await f.request("workbenchResponse", {
      id: prompt.id,
      result: "late response",
    });
    const fixed = f.request("command", { id: "progress.fixed" });
    const windowTask = await waitFor(
      (event) =>
        event.event === "progressStart" &&
        event.payload.title === "Window task",
    );
    assert.equal(windowTask.cancellable, false);
    assert.equal(
      await f.request("cancelProgress", { id: windowTask.id }),
      false,
    );
    await f.request("command", { id: "progress.release" });
    assert.equal(await fixed, "complete");
    await assert.rejects(
      f.request("command", { id: "progress.error" }),
      /task failed/,
    );
    const failure = f.events.find(
      (event) =>
        event.event === "progressStart" && event.payload.title === "Fails",
    );
    assert.ok(
      f.events.some(
        (event) =>
          event.event === "progressEnd" &&
          event.payload.id === failure.payload.id,
      ),
    );
    assert.deepEqual(await f.request("command", { id: "progress.tokens" }), {
      count: 1,
      cancelled: true,
    });
  },
);
test("wildcard startup precedes startup-finished while generic language activation waits for a document", async (t) => {
  const f = await fixture(t);
  const wildcard = await f.extension(
    "wildcard-startup",
    { activationEvents: ["*"] },
    "exports.activate = async () => { await new Promise(resolve => setTimeout(resolve, 30)); };",
  );
  const startup = await f.extension(
    "after-startup",
    { activationEvents: ["onStartupFinished"] },
    "exports.activate = () => { if (!require('vscode').extensions.getExtension('test.wildcard-startup').isActive) throw Error('wildcard still starting'); };",
  );
  const language = await f.extension(
    "any-language",
    { activationEvents: ["onLanguage"], displayName: "%displayName%" },
    "exports.activate = (ctx) => require('vscode').commands.registerCommand('test.localized', () => ctx.extension.packageJSON.displayName);",
  );
  await writeFile(
    path.join(language.installPath, "package.nls.json"),
    JSON.stringify({
      displayName: { message: "Any language" },
    }),
  );
  const idle = await f.request("initialize", {
    storageRoot: f.root,
    extensions: [wildcard, startup, language],
    deferWorkspaceActivation: true,
  });
  assert.deepEqual(
    idle.map(({ status }) => status),
    ["idle", "idle", "idle"],
  );
  const started = await f.request("activateWorkspace");
  assert.deepEqual(
    started.map(({ status }) => status),
    ["active", "active", "idle"],
  );
  const opened = await f.request("activateLanguage", { language: "python" });
  assert.deepEqual(
    opened.map(({ status }) => status),
    ["active", "active", "active"],
  );
  assert.equal(
    await f.request("command", { id: "test.localized" }),
    "Any language",
  );
});

test(
  "workspaceContains activates matching projects once and isolates failures",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t),
      project = path.join(f.root, "project");
    await mkdir(path.join(project, "packages", "core"), { recursive: true });
    await mkdir(path.join(project, "node_modules", "local"), {
      recursive: true,
    });
    await writeFile(path.join(project, "package.json"), "{}");
    await writeFile(path.join(project, "packages", "core", "build.gradle"), "");
    await writeFile(path.join(project, "packages", "core", "Readme.md"), "");
    await writeFile(
      path.join(project, "packages", "core", "project,notes.txt"),
      "",
    );
    await writeFile(
      path.join(project, "node_modules", "local", "tool.config"),
      "",
    );
    const source = `const v = require('vscode'); let count = 0; exports.activate = () => { count++; v.commands.registerCommand('project.count', () => count); };`;
    const exact = await f.extension(
      "exact-project",
      {
        activationEvents: [
          "workspaceContains:package.json",
          "workspaceContains:**/package.json",
        ],
      },
      source,
    );
    const nested = await f.extension(
      "nested-project",
      { activationEvents: ["workspaceContains:**/{pom.xml,build.gradle}"] },
      "exports.activate = () => {};",
    );
    const chars = await f.extension(
      "class-project",
      { activationEvents: ["workspaceContains:**/[Rr]eadme.md"] },
      "exports.activate = () => {};",
    );
    const comma = await f.extension(
      "comma-project",
      { activationEvents: ["workspaceContains:**/project,notes.txt"] },
      "exports.activate = () => {};",
    );
    const ignored = await f.extension(
      "ignored-project",
      { activationEvents: ["workspaceContains:**/tool.config"] },
      "exports.activate = () => {};",
    );
    const absent = await f.extension(
      "absent-project",
      { activationEvents: ["workspaceContains:**/missing.toml"] },
      "exports.activate = () => { throw new Error('must stay idle'); };",
    );
    const broken = await f.extension(
      "broken-project",
      { activationEvents: ["workspaceContains:package.json"] },
      "exports.activate = () => { throw new Error('project activation failed'); };",
    );
    const initial = await f.request("initialize", {
      workspaceRoot: project,
      storageRoot: f.root,
      extensions: [exact, nested, chars, comma, ignored, absent, broken],
      deferWorkspaceActivation: true,
    });
    assert.ok(initial.every(({ status }) => status === "idle"));
    const state = await f.request("activateWorkspace");
    for (const ext of [exact, nested, chars, comma, ignored])
      assert.equal(state.find((entry) => entry.id === ext.id).status, "active");
    assert.equal(state.find((entry) => entry.id === absent.id).status, "idle");
    assert.match(
      state.find((entry) => entry.id === broken.id).error,
      /project activation failed/,
    );
    assert.equal(await f.request("command", { id: "project.count" }), 1);
  },
);
test("Explorer file changes notify listeners and recheck workspace activation", async (t) => {
  const f = await fixture(t);
  const project = path.join(f.root, "project");
  await mkdir(project);
  const listener = await f.extension(
    "file-events",
    { activationEvents: ["*"] },
    `
    const { workspace, commands, Uri } = require('vscode');
    let changes = [];
    exports.activate = ({ subscriptions }) => {
      subscriptions.push(
        workspace.onDidCreateFiles(({ files }) =>
          changes.push(['create', files.every(Uri.isUri), files.map(file => file.path.split('/').pop())])),
        workspace.onDidRenameFiles(({ files }) =>
          changes.push(['rename', files.map(file => [file.oldUri.path.split('/').pop(), file.newUri.path.split('/').pop()])])),
        workspace.onDidDeleteFiles(({ files }) =>
          changes.push(['delete', files.map(file => file.path.split('/').pop())])),
        commands.registerCommand('fileEvents.changes', () => changes),
      );
    };
    `,
  );
  const late = await f.extension(
    "rename-activation",
    { activationEvents: ["workspaceContains:project.marker"] },
    "exports.activate = () => {};",
  );
  const snapshot = await f.request("initialize", {
    workspaceRoot: project,
    storageRoot: f.root,
    extensions: [listener, late],
  });
  assert.equal(snapshot.find(({ id }) => id === late.id).status, "idle");
  const uri = (name) => pathToFileURL(path.join(project, name)).href;
  await writeFile(path.join(project, "project.marker"), "");
  const before = f.events.length;
  await f.request("workspaceFileChanges", {
    created: [uri("one file.txt")],
    renamed: [{ oldUri: uri("pending"), newUri: uri("project.marker") }],
    deleted: [uri("old.txt"), uri("folder")],
  });
  assert.deepEqual(await f.request("command", { id: "fileEvents.changes" }), [
    ["create", true, ["one file.txt"]],
    ["rename", [["pending", "project.marker"]]],
    ["delete", ["old.txt", "folder"]],
  ]);
  await waitForHostEvent(
    f,
    ({ event, payload }) =>
      event === "extensionStatus" &&
      payload.id === late.id &&
      payload.status === "active",
    before,
  );
});

test("workspaceContains activates when an extension creates its project marker", async (t) => {
  const f = await fixture(t);
  const project = path.join(f.root, "project");
  await mkdir(project);
  const extension = await f.extension(
    "late-project",
    { activationEvents: ["workspaceContains:project.marker"] },
    "exports.activate = () => {};",
  );
  const initial = await f.request("initialize", {
    workspaceRoot: project,
    storageRoot: f.root,
    extensions: [extension],
  });
  assert.equal(initial[0].status, "idle");
  await f.request("fileOperations", {
    files: [
      {
        kind: "create",
        uri: pathToFileURL(path.join(project, "project.marker")).href,
      },
    ],
  });
  await waitForHostEvent(
    f,
    (event) =>
      event.event === "extensionStatus" &&
      event.payload.id === extension.id &&
      event.payload.status === "active",
  );
});

test(
  "workspaceContains stays idle without a folder and rejects escaping paths",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t),
      project = path.join(f.root, "project");
    await mkdir(project);
    await writeFile(path.join(f.root, "outside.json"), "{}");
    if (process.platform !== "win32")
      await symlink(
        path.join(f.root, "outside.json"),
        path.join(project, "linked.json"),
      );
    const ext = await f.extension(
      "escaping-project",
      {
        activationEvents: [
          "workspaceContains:../outside.json",
          "workspaceContains:linked.json",
          "workspaceContains:/outside.json",
        ],
      },
      "exports.activate = () => { throw new Error('must stay idle'); };",
    );
    const noFolder = await f.request("initialize", {
      storageRoot: f.root,
      extensions: [ext],
    });
    assert.equal(noFolder[0].status, "idle");
    const state = await f.request("initialize", {
      workspaceRoot: project,
      storageRoot: f.root,
      extensions: [ext],
    });
    assert.equal(state[0].status, "idle");
    assert.ok(
      f.events.some(
        (event) =>
          event.event === "output" &&
          event.payload.text.includes("Invalid workspaceContains pattern"),
      ),
    );
  },
);
test(
  "real host activates on demand, registers LSP, expands trees, routes commands, isolates API failures and supports webview messages",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "sample",
      {
        contributes: {
          languages: [{ id: "sample" }],
          commands: [{ command: "sample.open", title: "Open sample" }],
          views: { sample: [{ id: "sample.tree", name: "Sample tree" }] },
        },
      },
      `
    const vscode = require('vscode');
    const devyy = require('devyy');
    const { LanguageClient, TransportKind } = require('vscode-languageclient/node');
    exports.activate = async context => {
      console.log('extension logging preserves protocol');
      const client = new LanguageClient('sample', 'Sample', { module: context.asAbsolutePath('server.cjs'), transport: TransportKind.stdio }, { documentSelector: [{ language: 'sample' }], initializationOptions: { fixture: true } });
      client.start();
      vscode.window.registerTreeDataProvider('sample.tree', { getChildren: parent => parent ? [{ label: 'Child' }] : [{ label: 'Root', collapsibleState: 1 }], getTreeItem: element => ({ ...element, command: { command: 'sample.open', title: 'Open', arguments: [element.label] } }) });
      vscode.commands.registerCommand('sample.open', value => {
        const panel = vscode.window.createWebviewPanel('sample.panel', 'Sample panel', 1, { enableScripts: true });
        panel.webview.onDidReceiveMessage(message => panel.webview.postMessage({ received: message }));
        panel.webview.html = '<h1>' + (value || 'Sample') + '</h1>';
      });
      devyy.ui.registerView('sample.native', { title: 'Native view', body: [{ type: 'text', text: 'Uses Devyy controls' }] });
      await context.globalState.update('active', true);
    };`,
    );
    const broken = await f.extension(
      "broken",
      {
        contributes: { commands: [{ command: "broken.go", title: "Broken" }] },
      },
      `const vscode = require('vscode'); exports.activate = () => vscode.commands.executeCommand("devyy.unsupported.fixture");`,
    );
    let status = await f.request("initialize", {
      extensions: [ext, broken],
      workspaceRoot: f.root,
      storageRoot: path.join(f.root, "state"),
    });
    assert.ok(status.every((s) => s.status === "idle"));
    await f.request("activateLanguage", { language: "sample" });
    const server = f.events.find((e) => e.event === "languageServer").payload;
    assert.equal(server.language, "sample");
    assert.equal(server.command, process.execPath);
    assert.ok(server.args[0].endsWith("server.cjs"));
    assert.equal(server.initializationOptions.fixture, true);
    const roots = await f.request("tree", { id: "sample.tree" });
    assert.equal(roots[0].label, "Root");
    const children = await f.request("tree", {
      id: "sample.tree",
      parent: roots[0].key,
    });
    assert.equal(children[0].label, "Child");
    await f.request("treeCommand", { id: "sample.tree", key: children[0].key });
    const view = f.events.find((e) => e.event === "webview").payload;
    assert.equal(view.title, "Sample panel");
    assert.equal(view.html, "<h1>Child</h1>");
    await f.request("webviewMessage", { id: view.id, message: "hello" });
    assert.equal(
      f.events.find((e) => e.event === "webviewMessage").payload.message
        .received,
      "hello",
    );
    assert.ok(
      f.events.some(
        (e) => e.event === "nativeView" && e.payload.title === "Native view",
      ),
    );
    await assert.rejects(
      f.request("command", { id: "broken.go" }),
      /No extension registered command/,
    );
    status = await f.request("status");
    assert.equal(status.find((s) => s.id === broken.id).status, "error");
    assert.equal(status.find((s) => s.id === ext.id).status, "active");
    await f.request("command", { id: "sample.open" });
    await f.request("closeWebview", { id: view.id });
    assert.ok(
      f.events.some(
        (e) => e.event === "webviewClosed" && e.payload.id === view.id,
      ),
    );
    await f.request("shutdown");
  },
);
test(
  "dependencies activate first, cycles fail and package resources cannot escape",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const dependency = await f.extension(
      "dependency",
      {},
      `exports.activate = () => ({ ready: true });`,
    );
    const main = await f.extension(
      "main",
      {
        activationEvents: ["onStartupFinished"],
        extensionDependencies: ["test.dependency"],
      },
      `const v = require('vscode'); exports.activate = context => { if (!v.extensions.getExtension('test.dependency').exports.ready) throw Error('Dependency not ready'); const panel=v.window.createWebviewPanel('test','Test',1,{}); let rejected=false; try { panel.webview.asWebviewUri(v.Uri.file(context.extensionPath + '/../dependency/package.json')); } catch { rejected=true; } if(!rejected)throw Error('Escaping resource was accepted'); };`,
    );
    const a = await f.extension(
      "a",
      {
        activationEvents: ["onStartupFinished"],
        extensionDependencies: ["test.b"],
      },
      "exports.activate=()=>{};",
    );
    const b = await f.extension(
      "b",
      { extensionDependencies: ["test.a"] },
      "exports.activate=()=>{};",
    );
    const status = await f.request("initialize", {
      extensions: [dependency, main, a, b],
      storageRoot: path.join(f.root, "state"),
    });
    assert.equal(status.find((s) => s.id === main.id).status, "active");
    assert.match(
      status.find((s) => s.id === a.id).error,
      /Circular extension dependency/,
    );
  },
);

test(
  "workbench requests remain interactive and documents, configuration, providers, URI handlers and resource URLs have real behavior",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "workbench",
      {
        activationEvents: ["onStartupFinished"],
        contributes: {
          configuration: {
            properties: {
              "fixture.enabled": { type: "boolean", default: true },
            },
          },
        },
      },
      `
    const v=require('vscode');let panel,seen=[];
    exports.activate=context=>{
      context.environmentVariableCollection.prepend('PATH','/fixture:');
      v.window.onDidChangeTextEditorSelection(e=>seen.push(e.selections[0].active.character));
      v.workspace.onDidChangeTextDocument(e=>seen.push(e.document.getText()));
      v.window.registerUriHandler({handleUri:uri=>seen.push(uri.query)});
      v.languages.registerHoverProvider('javascript',{provideHover:doc=>new v.Hover(doc.getText())});
      v.commands.registerCommand('fixture.inspect',()=>{panel=v.window.createWebviewPanel('fixture','Fixture',1,{enableScripts:true,localResourceRoots:[context.extensionUri]});const dir=panel.webview.asWebviewUri(v.Uri.joinPath(context.extensionUri,'assets'));const file=panel.webview.asWebviewUri(v.Uri.joinPath(context.extensionUri,'assets','entry.js'));panel.webview.html='<div>'+dir.toString()+'|'+file.toString()+'</div>';});
      v.commands.registerCommand('fixture.pick',async()=>{const choice=await v.window.showQuickPick([{label:'One'},{label:'Two'}]);panel.webview.postMessage(choice);});
      v.commands.registerCommand('fixture.check',async()=>{const d=await v.workspace.openTextDocument(v.Uri.file(context.asAbsolutePath('source.js')));await v.workspace.getConfiguration('fixture').update('enabled',false);panel.webview.postMessage({text:d.getText(),line:d.lineAt(1).text,offset:d.offsetAt(new v.Position(1,2)),position:d.positionAt(5),enabled:v.workspace.getConfiguration('fixture').enabled,seen});});
    };
  `,
    );
    await mkdir(path.join(ext.installPath, "assets"));
    await writeFile(
      path.join(ext.installPath, "assets/entry.js"),
      "export default 1",
    );
    await writeFile(
      path.join(ext.installPath, "source.js"),
      "let x=1;\nhello\n",
    );
    const status = await f.request("initialize", {
      extensions: [ext],
      workspaceRoot: f.root,
      storageRoot: path.join(f.root, "state"),
    });
    assert.equal(status[0].status, "active");
    assert.equal(
      (await f.request("readConfiguration"))["fixture.enabled"],
      true,
    );
    await f.request("updateConfiguration", {
      key: "fixture.enabled",
      value: false,
    });
    assert.equal(
      (await f.request("readConfiguration"))["fixture.enabled"],
      false,
    );
    await f.request("updateConfiguration", {
      key: "fixture.enabled",
      reset: true,
    });
    assert.equal(
      (await f.request("readConfiguration"))["fixture.enabled"],
      true,
    );
    await assert.rejects(
      f.request("updateConfiguration", {
        key: "unregistered.setting",
        value: true,
      }),
      /Unknown extension setting/,
    );
    await f.request("command", { id: "fixture.inspect" });
    const view = f.events.find((e) => e.event === "webview").payload;
    assert.match(
      view.html,
      process.platform === "win32"
        ? /http:\/\/devyy-extension\.localhost\/resource\/[\w-]+\/0\/assets\|/
        : /devyy-extension:\/\/localhost\/resource\/[\w-]+\/0\/assets\|/,
    );
    assert.match(view.html, /\/assets\/entry.js/);
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "webviewResources" &&
          e.payload.roots[0] === ext.installPath,
      ),
    );
    const pick = f.request("command", { id: "fixture.pick" });
    const waitForEvent = async (type) => {
      for (let i = 0; i < 200; i++) {
        const e = f.events.find((e) => e.event === type);
        if (e) return e;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw Error("No " + type);
    };
    const prompt = (await waitForEvent("quickInput")).payload;
    assert.equal(prompt.kind, "pick");
    await f.request("quickInputEvent", {
      ...prompt,
      kind: "selection",
      indices: [1],
    });
    await f.request("quickInputEvent", { ...prompt, kind: "accept" });
    await pick;
    assert.equal(
      f.events.filter((e) => e.event === "webviewMessage").at(-1).payload
        .message.label,
      "Two",
    );
    const uri = new URL("file://" + path.join(ext.installPath, "source.js"))
      .href;
    await f.request("editorState", {
      documents: [
        {
          uri,
          text: "unsaved\nhello\n",
          languageId: "javascript",
          isDirty: true,
        },
      ],
      activeUri: uri,
    });
    await f.request("editorState", {
      documents: [
        {
          uri,
          text: "unsaved\nhello\n",
          languageId: "javascript",
          isDirty: true,
          selectionKind: 3,
          selections: [
            {
              anchor: { line: 0, character: 0 },
              active: { line: 0, character: 3 },
            },
          ],
        },
      ],
      activeUri: uri,
    });
    await f.request("editorState", {
      documents: [
        {
          uri,
          text: "edited\nhello\n",
          languageId: "javascript",
          isDirty: true,
        },
      ],
      activeUri: uri,
    });
    const hover = await f.request("languageFeature", {
      method: "provideHover",
      uri,
      position: { line: 0, character: 0 },
    });
    assert.equal(hover[0].contents, "edited\nhello\n");
    await f.request("handleUri", {
      uri: "devyy://test.workbench/callback?code=fixture",
    });
    await f.request("command", { id: "fixture.check" });
    const result = f.events.filter((e) => e.event === "webviewMessage").at(-1)
      .payload.message;
    assert.equal(result.text, "edited\nhello\n");
    assert.equal(result.enabled, false);
    assert.equal(result.line, "hello");
    assert.equal(result.offset, 9);
    assert.deepEqual(result.seen, [3, "edited\nhello\n", "code=fixture"]);
  },
);

for (const [name, key] of [
  ["Codex", "DEVYY_CODEX_EXTENSION"],
  ["Claude", "DEVYY_CLAUDE_EXTENSION"],
])
  test(
    `real ${name} bundle activates and resolves its webview`,
    { skip: !process.env[key], timeout: 20000 },
    async (t) => {
      const f = await fixture(t);
      const installPath = process.env[key];
      const fs = await import("node:fs/promises");
      const m = JSON.parse(
        await fs.readFile(path.join(installPath, "package.json"), "utf8"),
      );
      const id = m.publisher + "." + m.name;
      const status = await f.request("initialize", {
        extensions: [{ id, installPath }],
        workspaceRoot: f.root,
        storageRoot: path.join(f.root, "state"),
      });
      assert.equal(status[0].status, "active", status[0].error);
      const view = Object.values(m.contributes.views)
        .flat()
        .find((v) => v.type === "webview");
      await f.request("resolveView", { id: view.id });
      const html = f.events.filter((e) => e.event === "webview").at(-1)
        ?.payload.html;
      assert.ok(html?.length > 100);
      assert.match(html, /devyy-extension:\/\/localhost\/resource\//);
    },
  );

test(
  "real bundled language client activates and registers its providers",
  { skip: !process.env.DEVYY_LEX_EXTENSION, timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const installPath = process.env.DEVYY_LEX_EXTENSION;
    await f.request("initialize", {
      extensions: [{ id: "lex.lex-vscode", installPath }],
      workspaceRoot: f.root,
      storageRoot: path.join(f.root, "state"),
    });
    const status = await f.request("activateLanguage", { language: "lex" });
    assert.equal(status[0].status, "active", status[0].error);
    assert.ok(f.events.some((e) => e.event === "languageProvider"));
  },
);

test(
  "VS Code provider commands and workbench command replies have real behavior",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "command-api",
      { activationEvents: ["onStartupFinished"] },
      `
    const v=require('vscode');
    exports.activate=context=>{
      v.languages.registerHoverProvider('javascript',{provideHover:doc=>new v.Hover(doc.getText())});
      v.languages.registerCompletionItemProvider('javascript',{provideCompletionItems:()=>[new v.CompletionItem('fixtureCompletion')]});
      const old=v.commands.registerCommand('fixture.replaced',()=>{throw Error('Old command');});
      v.commands.registerCommand('fixture.replaced',()=>42);old.dispose();
      v.commands.registerCommand('fixture.providers',async()=>{
        const uri=v.Uri.file(context.asAbsolutePath('file.js'));
        const hover=await v.commands.executeCommand('vscode.executeHoverProvider',uri,new v.Position(0,1));
        const completion=await v.commands.executeCommand('vscode.executeCompletionItemProvider',uri,new v.Position(0,1));
        if(hover.length!==1||completion.items[0].label!=='fixtureCompletion')throw Error('Providers were not executed');
        if(await v.commands.executeCommand('fixture.replaced')!==42)throw Error('Replacement disposed');
        if(!(await v.commands.getCommands(true)).includes('workbench.action.quickOpen'))throw Error('Missing built-ins');
      });
      v.commands.registerCommand('fixture.workbench',()=>v.commands.executeCommand('workbench.action.quickOpen'));
    };`,
    );
    await writeFile(path.join(ext.installPath, "file.js"), "let value=1;\n");
    await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    await f.request("command", { id: "fixture.providers" });
    const work = f.request("command", { id: "fixture.workbench" });
    let event;
    for (let i = 0; i < 200 && !event; i++) {
      event = f.events.find(
        (item) =>
          item.event === "workbenchRequest" &&
          item.payload.method === "executeBuiltin",
      );
      if (!event) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(event?.payload.params.command, "files");
    await f.request("workbenchResponse", { id: event.payload.id });
    await work;
  },
);

test("custom filesystem requests activate the provider for their URI scheme", async (t) => {
  const f = await fixture(t);
  const extension = await f.extension(
    "lazy-filesystem",
    { activationEvents: ["onFileSystem:fixture"] },
    "exports.activate = () => require('vscode').workspace.registerFileSystemProvider('fixture', { readFile: () => Buffer.from('from lazy provider') });",
  );
  const initial = await f.request("initialize", {
    storageRoot: f.root,
    extensions: [extension],
  });
  assert.equal(initial[0].status, "idle");
  const document = await f.request("readDocument", {
    uri: "fixture:/test.txt",
  });
  assert.equal(document.text, "from lazy provider");
  assert.equal((await f.request("status"))[0].status, "active");
});

test(
  "custom filesystems, content updates, CRLF positions and hidden tab inventory match document APIs",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "documents",
      { activationEvents: ["onStartupFinished"] },
      `
    const v=require('vscode');let emitter=new v.EventEmitter(),text='first',held,viewportEvents=0;
    const files=new Map();
    exports.activate=context=>{
      v.workspace.registerFileSystemProvider('memory',{
        readFile:()=>Buffer.from('a\\r\\nb\\nend'),
        writeFile:(uri,data,options)=>{
          if(!options.create||typeof options.overwrite!=='boolean')throw Error('Missing write options');
          if(files.has(uri.path)&&!options.overwrite)throw v.FileSystemError.FileExists(uri);
          files.set(uri.path,Buffer.from(data).toString());
        },
      });
      v.workspace.registerFileSystemProvider('readonly',{readFile:()=>Buffer.from('read only'),writeFile:()=>{throw Error('Must not write')}},{isReadonly:true});
      const old=v.workspace.registerTextDocumentContentProvider('live',{provideTextDocumentContent:()=> 'old'});
      v.workspace.registerTextDocumentContentProvider('live',{onDidChange:emitter.event,provideTextDocumentContent:async uri=>text});old.dispose();
      v.commands.registerCommand('documents.check',async()=>{
        const doc=await v.workspace.openTextDocument(v.Uri.parse('memory:/code.ts'));
        if(doc.positionAt(2).line!==0||doc.positionAt(2).character!==1||doc.positionAt(3).line!==1||doc.offsetAt(new v.Position(100,0))!==doc.getText().length)throw Error('CRLF positions are incorrect');
        if(v.workspace.fs.isWritableFileSystem('memory')!==true||v.workspace.fs.isWritableFileSystem('readonly')!==false)throw Error('Writability must be synchronous');
        await v.workspace.fs.writeFile(doc.uri,Buffer.from('value'));
        let refused=false;try{await v.workspace.fs.writeFile(v.Uri.parse('readonly:/a'),Buffer.from('x'));}catch(error){refused=error.code==='NoPermissions';}if(!refused)throw Error('Read-only provider was written or error code was wrong');
        refused=false;try{await v.workspace.openTextDocument(v.Uri.parse('unknown:'+context.asAbsolutePath('exists.txt')));}catch(error){refused=error.code==='Unavailable';}if(!refused)throw Error('Unknown URI used local filesystem');
        refused=false;try{await v.workspace.fs.readFile(v.Uri.file(context.asAbsolutePath('missing-file.txt')));}catch(error){refused=error.code==='FileNotFound';}if(!refused)throw Error('Local filesystem error was not translated');
        const live=await v.workspace.openTextDocument(v.Uri.parse('live:/overview.md'));if(live.getText()!=='first')throw Error('Replacement provider disposed by old registration');
      });
      v.commands.registerCommand('documents.change',()=>{text='latest';emitter.fire(v.Uri.parse('live:/overview.md'));});
      v.commands.registerCommand('documents.fileContents',()=>files.get('/created.ts'));
      v.commands.registerCommand('documents.tabs',()=>{
        if(v.window.visibleTextEditors.length!==2||v.window.tabGroups.all[0].tabs.length!==3)throw Error('Incorrect visible editors/open tabs');
        if(v.window.activeTextEditor.viewColumn!==2)throw Error('Missing view column');
        if(held&&held!==v.window.activeTextEditor)throw Error('Editor identity changed');held=v.window.activeTextEditor;
      });
      v.window.onDidChangeTextEditorVisibleRanges(({textEditor})=>{if(textEditor===held)viewportEvents++;});
      v.commands.registerCommand('documents.viewport',()=>({
        end: held.visibleRanges[0].end.character, text: held.document.getText(), events: viewportEvents,
      }));
      v.commands.registerCommand('documents.select',()=>{held.selection=new v.Selection(0,0,0,1);});
    };
  `,
    );
    await writeFile(
      path.join(ext.installPath, "exists.txt"),
      "Must not read through unknown scheme",
    );
    await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    await f.request("command", { id: "documents.check" });
    const virtualFile = "memory:/created.ts";
    await f.request("saveVirtualDocument", {
      uri: virtualFile,
      text: "keep me",
    });
    const create = (options) =>
      f.request("fileOperations", {
        files: [{ kind: "create", uri: virtualFile, options }],
      });
    await assert.rejects(create(), /FileExists|created\.ts/);
    await create({ ignoreIfExists: true });
    assert.equal(
      await f.request("command", { id: "documents.fileContents" }),
      "keep me",
    );
    await create({ overwrite: true, ignoreIfExists: true });
    assert.equal(
      await f.request("command", { id: "documents.fileContents" }),
      "",
    );
    assert.equal(
      (await f.request("readDocument", { uri: "live:/overview.md" })).readOnly,
      true,
    );
    await f.request("command", { id: "documents.change" });
    for (
      let i = 0;
      i < 200 && !f.events.some((event) => event.event === "documentContent");
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(
      f.events.find((event) => event.event === "documentContent").payload.text,
      "latest",
    );
    const documents = [
      { uri: "memory:/one.ts", text: "one", visible: true, viewColumn: 1 },
      { uri: "memory:/two.ts", text: "two", visible: true, viewColumn: 2 },
      { uri: "memory:/three.ts", text: "three", visible: false },
    ];
    await f.request("editorState", { documents, activeUri: "memory:/two.ts" });
    await f.request("command", { id: "documents.tabs" });
    await f.request("editorState", { documents, activeUri: "memory:/two.ts" });
    await f.request("command", { id: "documents.tabs" });
    const viewport = {
      editors: [
        {
          uri: "memory:/two.ts",
          visibleRanges: [
            {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
          ],
        },
      ],
    };
    await f.request("editorViewport", viewport);
    await f.request("editorViewport", viewport);
    assert.deepEqual(await f.request("command", { id: "documents.viewport" }), {
      end: 1,
      text: "two",
      events: 1,
    });
    await f.request("command", { id: "documents.select" });
    const selection = f.events.find(
      (event) =>
        event.event === "workbenchRequest" &&
        event.payload.method === "setSelections",
    ).payload;
    assert.equal(selection.params.selections[0].active.character, 1);
    await f.request("workbenchResponse", { id: selection.id, result: true });
  },
);

test(
  "extension pseudoterminals open once, stream input/output and close with correct lifetime",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "pseudo",
      { activationEvents: ["onStartupFinished"] },
      `
    const v=require('vscode');let terminal,other,writer=new v.EventEmitter(),closed=new v.EventEmitter(),names=new v.EventEmitter(),opens=0,closes=0,closeEvents=0,dimensions;
    exports.activate=()=>{
      v.window.onDidCloseTerminal(()=>closeEvents++);
      terminal=v.window.createTerminal({name:'Pseudo',pty:{onDidWrite:writer.event,onDidClose:closed.event,onDidChangeName:names.event,open:size=>{opens++;dimensions=size;writer.fire('hello\\r\\n');},handleInput:async text=>{writer.fire('echo:'+text);},setDimensions:size=>{dimensions=size;},close:()=>{closes++;closed.fire(0);}}});
      writer.fire('early\\r\\n');terminal.sendText('queued',false);names.fire('Custom console');
      other=v.window.createTerminal({name:'Other'});terminal.show();other.show();if(v.window.activeTerminal!==other)throw Error('Wrong active terminal');terminal.show();if(v.window.activeTerminal!==terminal)throw Error('Cannot change active terminal');
      v.commands.registerCommand('pseudo.check',async()=>{if(opens!==1||dimensions.columns!==100||await terminal.processId!==undefined)throw Error('Incorrect pseudoterminal open/size/process');});
      v.commands.registerCommand('pseudo.closed',()=>{if(closes!==1||closeEvents!==1||terminal.exitStatus.code!==0||terminal.exitStatus.reason!==3)throw Error('Pseudoterminal disposed more than once');other.dispose();if(v.window.terminals.length!==0||v.window.activeTerminal)throw Error('Closed terminals remain active');});
    };
  `,
    );
    await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    const created = f.events.find(
      (event) =>
        event.event === "terminalCreate" &&
        event.payload.options.pseudoterminal,
    ).payload;
    assert.equal(created.options.pty, undefined);
    assert.equal(
      f.events.find((event) => event.event === "terminalName").payload.name,
      "Custom console",
    );
    await f.request("pseudoTerminalOpen", {
      id: created.id,
      dimensions: { columns: 80, rows: 24 },
    });
    await f.request("pseudoTerminalOpen", {
      id: created.id,
      dimensions: { columns: 90, rows: 30 },
    });
    await f.request("pseudoTerminalInput", { id: created.id, text: "typed" });
    await f.request("pseudoTerminalResize", {
      id: created.id,
      dimensions: { columns: 100, rows: 32 },
    });
    await f.request("command", { id: "pseudo.check" });
    assert.deepEqual(
      f.events
        .filter((event) => event.event === "pseudoTerminalOutput")
        .map((event) => event.payload.text),
      ["early\r\n", "hello\r\n", "echo:queued", "echo:typed"],
    );
    await f.request("terminalState", {
      id: created.id,
      closed: true,
      exitCode: 0,
      reason: 3,
    });
    await f.request("terminalState", {
      id: created.id,
      closed: true,
      exitCode: 0,
      reason: 3,
    });
    await f.request("command", { id: "pseudo.closed" });
  },
);

test("the host reports which extension requested a nonzero process exit", async (t) => {
  const f = await fixture(t);
  const ext = await f.extension(
    "exit-diagnostics",
    { activationEvents: ["*"] },
    "exports.activate = () => process.exit(1);",
  );
  void f.request("initialize", {
    extensions: [ext],
    storageRoot: path.join(f.root, "state"),
  });
  const output = await waitForHostEvent(
    f,
    ({ event, payload }) =>
      event === "output" && payload.text.startsWith("Node.js exited with code"),
  );
  assert.equal(output.level, "error");
  assert.equal(output.name, ext.id);
  assert.match(output.text, /exited with code 1/);
});

test("save participants run in order, await edits, and retire repeatedly failing listeners", async (t) => {
  const changes = [];
  const f = await fixture(t, ({ params }) => {
    changes.push(params.documents[0]);
    return true;
  });
  const ext = await f.extension(
    "save-participants",
    { activationEvents: ["*"] },
    `
    const assert = require('node:assert/strict');
    const { workspace, commands, Position, TextEdit, TextDocumentSaveReason } = require('vscode');
    const events = [];
    exports.activate = ({ subscriptions }) => {
      const owner = { name: 'first' };
      workspace.onWillSaveTextDocument(function(event) {
        assert.equal(this, owner);
        assert.equal(event.reason, TextDocumentSaveReason.AfterDelay);
        events.push(['before', event.document.getText()]);
        event.waitUntil(Promise.resolve([TextEdit.insert(new Position(0, 0), 'first ')]));
        event.waitUntil(Promise.resolve([TextEdit.insert(new Position(0, 0), 'second ')]));
        queueMicrotask(() => assert.throws(() => event.waitUntil(Promise.resolve([]))));
      }, owner, subscriptions);
      subscriptions.push(
        workspace.onWillSaveTextDocument(event => {
          events.push(['failing', event.document.getText()]);
          event.waitUntil(Promise.reject(new Error('fixture save failure')));
        }),
        workspace.onWillSaveTextDocument(event => {
          events.push(['after', event.document.getText()]);
          event.waitUntil(Promise.resolve([TextEdit.insert(new Position(0, 0), 'last ')]));
        }),
        workspace.onDidSaveTextDocument(document => events.push(['saved', document.getText()])),
        commands.registerCommand('save.events', () => events),
      );
    };
    `,
  );
  const statuses = await f.request("initialize", {
    extensions: [ext],
    storageRoot: path.join(f.root, "state"),
  });
  assert.equal(statuses[0].status, "active", statuses[0].error);
  const uri = pathToFileURL(path.join(f.root, "document.txt")).href;
  for (let attempt = 0; attempt < 4; attempt++)
    await f.request("documentWillSave", {
      uri,
      text: "content",
      reason: 2,
      saveId: attempt + 1,
    });
  await f.request("documentSaved", { uri, text: "last first second content" });
  const events = await f.request("command", { id: "save.events" });
  assert.deepEqual(events.slice(0, 3), [
    ["before", "content"],
    ["failing", "first second content"],
    ["after", "first second content"],
  ]);
  assert.equal(events.filter(([name]) => name === "failing").length, 3);
  assert.deepEqual(events.at(-1), ["saved", "last first second content"]);
  assert.equal(changes.length, 8);
  assert.equal(changes[1].textBefore, "first second content");
});

test(
  "a stalled save participant exhausts the shared budget without blocking saves",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "save-timeout",
      { activationEvents: ["*"] },
      `
    const { workspace, commands } = require('vscode');
    let remainingCalls = 0;
    exports.activate = ({ subscriptions }) => {
      subscriptions.push(
        workspace.onWillSaveTextDocument(event => event.waitUntil(new Promise(() => {}))),
        workspace.onWillSaveTextDocument(() => remainingCalls++),
        commands.registerCommand('save.remainingCalls', () => remainingCalls),
      );
    };
    `,
    );
    const statuses = await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    assert.equal(statuses[0].status, "active", statuses[0].error);
    const uri = pathToFileURL(path.join(f.root, "document.txt")).href;
    await f.request("documentWillSave", { uri, text: "content", reason: 1 });
    assert.equal(await f.request("command", { id: "save.remainingCalls" }), 0);
    assert.ok(
      f.events.some(
        ({ event, payload }) =>
          event === "output" &&
          payload.name === ext.id &&
          /time budget/.test(payload.text),
      ),
    );
    await f.request("documentSaved", { uri, text: "content" });
  },
);

test("document events preserve incremental UTF-16 ranges, undo and redo across one snapshot", async (t) => {
  const f = await fixture(t);
  const ext = await f.extension(
    "document-transactions",
    { activationEvents: ["*"] },
    `
    const { workspace, commands, Range } = require('vscode');
    const events = [];
    exports.activate = ({ subscriptions }) => {
      subscriptions.push(
        workspace.onDidChangeTextDocument(event => events.push({
          version: event.document.version,
          text: event.document.getText(),
          dirty: event.document.isDirty,
          reason: event.reason,
          changes: event.contentChanges.map(change => ({
            isRange: change.range instanceof Range,
            start: [change.range.start.line, change.range.start.character],
            offset: change.rangeOffset,
            length: change.rangeLength,
            text: change.text,
          })),
        })),
        commands.registerCommand('document.transactions', () => events),
      );
    };
    `,
  );
  const statuses = await f.request("initialize", {
    extensions: [ext],
    storageRoot: path.join(f.root, "state"),
  });
  assert.equal(statuses[0].status, "active", statuses[0].error);
  const uri = "memory:/transactions.txt";
  const before = "🙂x\r\nabc";
  const after = "🙂y\r\naBc";
  await f.request("editorState", { documents: [{ uri, text: before }] });
  const changes = [
    { from: 2, to: 3, text: "y" },
    { from: 6, to: 7, text: "B" },
  ];
  const undoChanges = [
    { from: 2, to: 3, text: "x" },
    { from: 6, to: 7, text: "b" },
  ];
  await f.request("editorState", {
    documents: [
      {
        uri,
        text: after,
        isDirty: true,
        incremental: {
          before,
          transactions: [
            { changes },
            { reason: 1, changes: undoChanges },
            { reason: 2, changes },
          ],
        },
      },
    ],
  });
  await f.request("documentSaved", { uri, text: after });
  const events = await f.request("command", { id: "document.transactions" });
  assert.deepEqual(
    events.map(({ version, reason, text, dirty }) => [
      version,
      reason,
      text,
      dirty,
    ]),
    [
      [2, undefined, after, true],
      [3, 1, before, true],
      [4, 2, after, true],
      [4, undefined, after, false],
    ],
  );
  assert.deepEqual(events[0].changes, [
    { isRange: true, start: [1, 1], offset: 6, length: 1, text: "B" },
    { isRange: true, start: [0, 2], offset: 2, length: 1, text: "y" },
  ]);
  assert.deepEqual(events.at(-1).changes, []);
});

test(
  "split editor events preserve tab handles and report only actual state changes",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "split-events",
      { activationEvents: ["*"] },
      `
    const { window, commands } = require('vscode');
    let right, second;
    const events = [];
    exports.activate = ({ subscriptions }) => {
      subscriptions.push(
        window.tabGroups.onDidChangeTabs(({ opened, closed, changed }) =>
          events.push(['tabs', opened.length, closed.length, changed.length])),
        window.tabGroups.onDidChangeTabGroups(({ opened, closed, changed }) =>
          events.push(['groups', opened.map(g => g.viewColumn), closed.map(g => g.viewColumn), changed.map(g => g.viewColumn)])),
        window.onDidChangeTextEditorSelection(event =>
          events.push(['selection', event.textEditor.document.uri.path, event.kind, event.selections[0].isReversed])),
        window.onDidChangeTextEditorVisibleRanges(event =>
          events.push(['viewport', event.textEditor.document.uri.path, event.visibleRanges[0].end.character])),
        commands.registerCommand('split.capture', () => {
          [ , second ] = window.tabGroups.all;
          right = second.tabs[0];
          if (![window.tabGroups.all, second, second.tabs, right].every(Object.isFrozen))
            throw Error('Tab and group handles must be read-only');
          return events.splice(0);
        }),
        commands.registerCommand('split.read', () => ({
          events: events.splice(0),
          activeColumn: window.tabGroups.activeTabGroup.viewColumn,
          groups: window.tabGroups.all.map(group => [group.activeTab?.label, group.tabs.length]),
          sameHandle: window.tabGroups.all.some(group => group.tabs.includes(right)),
        })),
        commands.registerCommand('split.close', () => window.tabGroups.close(window.tabGroups.activeTabGroup, true)),
        commands.registerCommand('split.closeOldGroup', () => window.tabGroups.close(second)),
      );
    };
    `,
    );
    const statuses = await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    assert.equal(statuses[0].status, "active", statuses[0].error);
    const left = {
      uri: "memory:/left.ts",
      text: "left",
      visible: true,
      viewColumn: 1,
      tabColumn: 1,
    };
    const right = {
      uri: "memory:/right.ts",
      text: "right",
      visible: true,
      viewColumn: 2,
      tabColumn: 2,
    };
    const initial = { documents: [left, right], activeUri: left.uri };
    await f.request("editorState", initial);
    await f.request("command", { id: "split.capture" });
    await f.request("editorState", initial);
    assert.deepEqual(
      (await f.request("command", { id: "split.read" })).events,
      [],
    );
    const start = { line: 0, character: 0 };
    const end = { line: 0, character: 2 };
    const focused = {
      documents: [
        left,
        {
          ...right,
          isDirty: true,
          selections: [{ anchor: end, active: start }],
          selectionKind: 2,
          visibleRanges: [{ start, end }],
        },
      ],
      activeUri: right.uri,
    };
    await f.request("editorState", focused);
    await f.request("editorState", focused);
    const focusedState = await f.request("command", { id: "split.read" });
    assert.deepEqual(focusedState, {
      events: [
        ["groups", [], [], [1, 2]],
        ["tabs", 0, 0, 1],
        ["selection", "/right.ts", 2, true],
        ["viewport", "/right.ts", 2],
      ],
      activeColumn: 2,
      groups: [
        ["left.ts", 1],
        ["right.ts", 1],
      ],
      sameHandle: true,
    });
    const closing = f.request("command", { id: "split.close" });
    const request = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" && payload.method === "closeTabs",
    );
    assert.deepEqual(request.params, {
      tabs: [right.uri],
      preserveFocus: true,
    });
    await f.request("workbenchResponse", { id: request.id, result: false });
    assert.equal(await closing, false);
    await f.request("editorState", {
      documents: [
        { ...left, visible: false },
        { ...right, tabColumn: 1, viewColumn: 1 },
      ],
      activeUri: right.uri,
    });
    const merged = await f.request("command", { id: "split.read" });
    assert.deepEqual(merged.groups, [["right.ts", 2]]);
    assert.equal(merged.sameHandle, true);
    assert.ok(
      merged.events.some(
        ([event, , closed]) => event === "groups" && closed.includes(2),
      ),
    );
    await assert.rejects(
      f.request("command", { id: "split.closeOldGroup" }),
      /no longer open/,
    );
    await f.request("editorState", {
      documents: [
        { ...right, tabColumn: 1, viewColumn: 1 },
        { ...left, visible: false },
      ],
      activeUri: right.uri,
    });
    const reordered = await f.request("command", { id: "split.read" });
    assert.ok(
      reordered.events.some(
        ([event, opened, closed, changed]) =>
          event === "tabs" && opened === 0 && closed === 0 && changed === 2,
      ),
    );
  },
);

test(
  "showTextDocument uses the existing document and returns its placed selection",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "show-and-reveal",
      { activationEvents: ["*"] },
      `
    const { workspace, window, commands, Position, Range, ViewColumn, TextEditorRevealType } = require('vscode');
    exports.activate = ({ subscriptions }) => {
      subscriptions.push(commands.registerCommand('editor.showAndReveal', async () => {
        const doc = await workspace.openTextDocument({ language: 'plaintext', content: 'original buffer' });
        const range = new Range(new Position(0, 1), new Position(0, 5));
        const editor = await window.showTextDocument(doc, { viewColumn: ViewColumn.Beside, preserveFocus: true, selection: range });
        return {
          sameDoc: editor.document === doc,
          column: editor.viewColumn,
          selected: editor.document.getText(editor.selection),
          revealIsVoid: editor.revealRange(range, TextEditorRevealType.AtTop) === undefined,
        };
      }));
    };
    `,
    );
    const statuses = await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    assert.equal(statuses[0].status, "active", statuses[0].error);
    const showing = f.request("command", { id: "editor.showAndReveal" });
    const show = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" && payload.method === "showDocument",
    );
    assert.match(show.params.uri, /^untitled:/);
    assert.equal(show.params.text, "original buffer");
    assert.equal(show.params.options.preserveFocus, true);
    await f.request("workbenchResponse", {
      id: show.id,
      result: {
        viewColumn: 2,
        selections: [
          {
            anchor: { line: 0, character: 1 },
            active: { line: 0, character: 5 },
          },
        ],
      },
    });
    assert.deepEqual(await showing, {
      sameDoc: true,
      column: 2,
      selected: "rigi",
      revealIsVoid: true,
    });
    const reveal = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" && payload.method === "revealRange",
    );
    assert.equal(reveal.params.uri, show.params.uri);
    assert.equal(reveal.params.revealType, 3);
    await f.request("workbenchResponse", { id: reveal.id, result: null });
  },
);

test(
  "insertSnippet sends live templates and all default selections to the editor",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "live-snippet",
      { activationEvents: ["*"] },
      `
    const { window, commands, SnippetString } = require('vscode');
    exports.activate = ({ subscriptions }) => {
      subscriptions.push(commands.registerCommand('snippet.insert', async () => {
        const editor = window.activeTextEditor;
        const snippet = new SnippetString()
          .appendPlaceholder(nested => nested.appendTabstop())
          .appendTabstop()
          .appendChoice(['a,b', 'c|d'])
          .appendVariable('TM_SELECTED_TEXT');
        const success = await editor.insertSnippet(snippet, undefined, { undoStopAfter: false });
        return { success, text: editor.document.getText(), selection: editor.selection.active.character };
      }));
    };
    `,
    );
    const statuses = await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    assert.equal(statuses[0].status, "active", statuses[0].error);
    const uri = "memory:/snippets.txt";
    const selections = [0, 1].map((line) => ({
      anchor: { line, character: 0 },
      active: { line, character: 1 },
    }));
    await f.request("editorState", {
      documents: [{ uri, text: "a\nb", selections }],
      activeUri: uri,
    });
    const inserting = f.request("command", { id: "snippet.insert" });
    const insert = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" && payload.method === "insertSnippet",
    );
    assert.deepEqual(insert.params, {
      uri,
      fileName:
        process.platform === "win32" ? "\\snippets.txt" : "/snippets.txt",
      template: "${1:$2}$3${4|a\\,b,c\\|d|}${TM_SELECTED_TEXT}",
      ranges: selections.map(({ anchor, active }) => ({
        start: anchor,
        end: active,
      })),
      textBefore: "a\nb",
      options: { undoStopAfter: false },
    });
    const position = { line: 0, character: 2 };
    await f.request("workbenchResponse", {
      id: insert.id,
      result: {
        text: "expanded",
        selections: [{ anchor: position, active: position }],
      },
    });
    assert.deepEqual(await inserting, {
      success: true,
      text: "expanded",
      selection: 2,
    });
  },
);

test("extensions can subclass Uri and round-trip non-HTTP URI components", async (t) => {
  const f = await fixture(t);
  const ext = await f.extension(
    "uri-components",
    { activationEvents: ["*"] },
    `
    const assert = require('node:assert/strict');
    const { Uri, commands } = require('vscode');
    class RevisionUri extends Uri {
      constructor(uri) { super(uri ?? { scheme: 'unknown' }); }
    }
    exports.activate = () => {
      assert.equal(new RevisionUri().toString(), 'unknown:');
      const source = Uri.parse('memory:/space%20%23/file?ref%3Da%2Fb#section%20one');
      const revision = new RevisionUri(source);
      assert.equal(revision.path, '/space #/file');
      assert.equal(revision.query, 'ref=a/b');
      assert.equal(revision.fragment, 'section one');
      assert.equal(revision.toString(), 'memory:/space%20%23/file?ref%3Da%2Fb#section%20one');
      assert.equal(revision.with({ fragment: null }).fragment, '');
      assert.equal(revision.with({}), revision);
      assert.equal(Uri.joinPath(revision, '..', 'next #').path, '/space #/next #');
      assert.equal(Uri.joinPath(revision, '..').query, 'ref=a/b');
      assert.equal(Uri.parse('untitled:Untitled-1').path, 'Untitled-1');
      assert.equal(Uri.parse('https://example.test/A:/path').path, '/A:/path');
      assert.throws(() => Uri.parse('/relative', true));
      const windows = Uri.from({ scheme: 'file', path: '/C:/work/project' });
      assert.equal(windows.fsPath.replaceAll(String.fromCharCode(92), '/'), 'c:/work/project');
      const share = Uri.file('//server/share/project');
      assert.equal(share.authority, 'server');
      assert.equal(share.fsPath.replaceAll(String.fromCharCode(92), '/'), '//server/share/project');
      commands.registerCommand('uri.revive', value => [Uri.isUri(value), value.path, value.query]);
    };
    `,
  );
  const statuses = await f.request("initialize", {
    extensions: [ext],
    storageRoot: path.join(f.root, "state"),
  });
  assert.equal(statuses[0].status, "active", statuses[0].error);
  assert.deepEqual(
    await f.request("command", {
      id: "uri.revive",
      args: [{ $mid: 1, scheme: "memory", path: "/file #", query: "ref=a/b" }],
    }),
    [true, "/file #", "ref=a/b"],
  );
});

test("Windows document URIs share editor state, options, viewport and language events", async (t) => {
  const f = await fixture(t);
  const ext = await f.extension(
    "editor-events",
    { activationEvents: ["*"] },
    `
    const v = require('vscode');
    let original;
    const events = [];
    exports.activate = ({ subscriptions }) => {
      subscriptions.push(
        v.window.onDidChangeTextEditorOptions(({ textEditor, options }) =>
          events.push(['options', textEditor === original, options.tabSize])),
        v.window.onDidChangeTextEditorViewColumn(({ textEditor, viewColumn }) =>
          events.push(['column', textEditor === original, viewColumn])),
        v.window.onDidChangeTextEditorVisibleRanges(({ textEditor, visibleRanges }) =>
          events.push(['viewport', textEditor === original, visibleRanges[0].end.character])),
        v.workspace.onDidSaveTextDocument(doc => events.push(['save', doc === original.document])),
        v.languages.registerHoverProvider('typescript', { provideHover: () => new v.Hover('Windows document') }),
        v.commands.registerCommand('editor.capture', () => {
          original = v.window.activeTextEditor;
          return [original.document.getText(), original.options.tabSize, original.viewColumn];
        }),
        v.commands.registerCommand('editor.events', () => events),
      );
    };
    `,
  );
  const statuses = await f.request("initialize", {
    extensions: [ext],
    storageRoot: path.join(f.root, "state"),
  });
  assert.equal(statuses[0].status, "active", statuses[0].error);
  const uri = "file:///C:/project/file%20name.ts";
  const doc = { uri, text: "hello", languageId: "typescript" };
  await f.request("editorState", {
    documents: [{ ...doc, options: { tabSize: 4 }, viewColumn: 1 }],
    activeUri: uri,
  });
  assert.deepEqual(await f.request("command", { id: "editor.capture" }), [
    "hello",
    4,
    1,
  ]);
  const moved = {
    documents: [{ ...doc, options: { tabSize: 2 }, viewColumn: 2 }],
    activeUri: "file:///c%3A/project/file%20name.ts",
  };
  await f.request("editorState", moved);
  await f.request("editorState", moved);
  await f.request("editorViewport", {
    editors: [
      {
        uri,
        visibleRanges: [
          { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        ],
      },
    ],
  });
  await f.request("documentSaved", { uri, text: "hello" });
  const hover = await f.request("languageFeature", {
    method: "provideHover",
    uri,
    position: { line: 0, character: 0 },
  });
  assert.equal(hover[0].contents, "Windows document");
  assert.deepEqual(await f.request("command", { id: "editor.events" }), [
    ["options", true, 2],
    ["column", true, 2],
    ["viewport", true, 3],
    ["save", true],
  ]);
});

test("extensions can read and inspect nested configuration during activation", async (t) => {
  const f = await fixture(t);
  const ext = await f.extension(
    "nested-config",
    {
      activationEvents: ["*"],
      contributes: {
        configuration: {
          properties: {
            "fixtureLens.enabled": { type: "boolean", default: true },
            "fixtureLens.gutter.color": { type: "string", default: "blue" },
            "fixtureLens.replace": { type: "array", default: ["error"] },
            "fixtureLens.optional": { default: null },
            "fixtureLens.appearance": {
              type: "object",
              default: { foreground: "purple", font: { bold: true, size: 12 } },
            },
          },
        },
        configurationDefaults: { "fixtureLens.gutter.color": "purple" },
      },
    },
    `
    const assert = require('node:assert/strict');
    const { workspace, commands } = require('vscode');
    exports.activate = () => {
      const config = workspace.getConfiguration();
      assert.deepEqual(config.get('fixtureLens'), {
        enabled: true, gutter: { color: 'purple' }, replace: ['error'], optional: null,
        appearance: { foreground: 'purple', font: { bold: true, size: 12 } },
      });
      assert.equal(config.get('fixtureLens.optional', 'fallback'), null);
      assert.equal(config.fixtureLens.gutter.color, 'purple');
      config.get('fixtureLens').replace.push('warning');
      assert.deepEqual(workspace.getConfiguration('fixtureLens').get('replace'), ['error']);
      commands.registerCommand('config.updateNested', async () => {
        await workspace.getConfiguration('fixtureLens').update('enabled', false);
        await workspace.getConfiguration('fixtureLens').update('appearance', { font: { size: 16 } });
        return {
          effective: config.get('fixtureLens'),
          inspected: config.inspect('fixtureLens.enabled'),
          groupIsRegistered: config.inspect('fixtureLens') !== undefined,
        };
      });
    };
    `,
  );
  const statuses = await f.request("initialize", {
    extensions: [ext],
    storageRoot: path.join(f.root, "state"),
  });
  assert.equal(statuses[0].status, "active", statuses[0].error);
  const result = await f.request("command", { id: "config.updateNested" });
  assert.equal(result.effective.enabled, false);
  assert.equal(result.effective.gutter.color, "purple");
  assert.deepEqual(result.effective.appearance, {
    foreground: "purple",
    font: { bold: true, size: 16 },
  });
  assert.equal(result.inspected.defaultValue, true);
  assert.equal(result.inspected.globalValue, false);
  assert.equal(result.groupIsRegistered, false);
});

test(
  "commands called during activation do not deadlock, return values, and revive URI arguments",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "command-cycle",
      {
        activationEvents: ["*"],
        contributes: {
          commands: [{ command: "cycle.inspect", title: "Inspect" }],
        },
      },
      `
    const v = require('vscode');
    exports.activate = async () => {
      v.commands.registerCommand('cycle.inner', value => value + 1);
      const n = await v.commands.executeCommand('cycle.inner', 3);
      await v.commands.executeCommand('setContext', 'cycle.ready', n === 4);
      v.commands.registerCommand('cycle.inspect', uri => ({ path: uri.fsPath, joined: v.Uri.joinPath(uri, 'child').toString(), isUri: v.Uri.isUri(uri) }));
    };
  `,
    );
    await f.request("initialize", {
      extensions: [ext],
      workspaceRoot: f.root,
      storageRoot: path.join(f.root, "state"),
    });
    const result = await f.request("command", {
      id: "cycle.inspect",
      args: [{ $mid: 1, external: pathToFileURL(f.root).href }],
    });
    assert.equal(
      result.path,
      process.platform === "win32"
        ? f.root.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())
        : f.root,
    );
    assert.equal(result.isUri, true);
    assert.ok(result.joined.endsWith("/child"));
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "context" &&
          e.payload.key === "cycle.ready" &&
          e.payload.value === true,
      ),
    );
  },
);

test(
  "extension secret storage awaits native operations and isolates extension namespaces",
  { timeout: 8000 },
  async (t) => {
    const f = await fixture(t);
    const first = await f.extension(
      "secrets-one",
      { activationEvents: ["*"] },
      `const v=require('vscode');exports.activate=async context=>{const changes=[];context.secrets.onDidChange(e=>changes.push(e.key));await context.secrets.store('token','synthetic-test-secret');const saved=await context.secrets.get('token');await context.secrets.delete('token');await v.commands.executeCommand('setContext','secret.one',{saved,missing:await context.secrets.get('token')===undefined,changes});};`,
    );
    const second = await f.extension(
      "secrets-two",
      { activationEvents: ["*"] },
      `const v=require('vscode');exports.activate=async context=>v.commands.executeCommand('setContext','secret.two',await context.secrets.get('token')===undefined);`,
    );
    await f.request("initialize", {
      extensions: [first, second],
      workspaceRoot: f.root,
      storageRoot: path.join(f.root, "state"),
    });
    const one = f.events.find(
      (e) => e.event === "context" && e.payload.key === "secret.one",
    ).payload.value;
    assert.equal(one.saved, "synthetic-test-secret");
    assert.equal(one.missing, true);
    assert.deepEqual(one.changes, ["token", "token"]);
    assert.equal(
      f.events.find(
        (e) => e.event === "context" && e.payload.key === "secret.two",
      ).payload.value,
      true,
    );
  },
);
test(
  "output channels support log levels, event listeners, clear, replace, show and multi-arg formatting",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "output-test",
      { activationEvents: ["*"] },
      `const v = require("vscode");
exports.activate = async () => {
  const channel = v.window.createOutputChannel("TestChannel", { log: true });
  channel.append("hello ");
  channel.appendLine("world");
  channel.replace("replaced output");
  channel.clear();
  channel.show(true);

  channel.trace("trace should be ignored");
  channel.debug("debug should be ignored");
  channel.info("info formatted: %s has %d points", "alpha", 100);
  channel.warn("warn text");
  channel.error("error text");

  const changes = [];
  channel.onDidChangeLogLevel(lvl => changes.push(lvl));
  channel.logLevel = v.LogLevel.Trace;
  channel.trace("trace now allowed");

  await v.commands.executeCommand("setContext", "output.done", { changes, logLevel: channel.logLevel });
};`,
    );
    await f.request("initialize", {
      extensions: [ext],
      workspaceRoot: f.root,
      storageRoot: path.join(f.root, "state"),
    });

    const done = f.events.find(
      (e) => e.event === "context" && e.payload.key === "output.done",
    )?.payload?.value;
    assert.ok(done, "Context output.done should be set");
    assert.deepEqual(done.changes, [1]);
    assert.equal(done.logLevel, 1);

    assert.ok(
      f.events.some(
        (e) =>
          e.event === "outputChannelCreated" &&
          e.payload.name === "TestChannel",
      ),
      "channel created event emitted",
    );
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "output" &&
          e.payload.name === "TestChannel" &&
          e.payload.text === "hello ",
      ),
      "append emitted",
    );
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "output" &&
          e.payload.name === "TestChannel" &&
          e.payload.text === "world",
      ),
      "appendLine emitted",
    );
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "outputReplace" &&
          e.payload.name === "TestChannel" &&
          e.payload.text === "replaced output",
      ),
      "replace emitted",
    );
    assert.ok(
      f.events.some(
        (e) => e.event === "outputClear" && e.payload.name === "TestChannel",
      ),
      "clear emitted",
    );
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "outputShow" &&
          e.payload.name === "TestChannel" &&
          e.payload.preserveFocus === true,
      ),
      "show emitted",
    );
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "output" &&
          e.payload.text === "info formatted: alpha has 100 points" &&
          e.payload.level === "info",
      ),
      "info formatted emitted",
    );
    assert.ok(
      !f.events.some(
        (e) =>
          e.event === "output" && e.payload.text === "trace should be ignored",
      ),
      "trace was ignored at info level",
    );
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "output" &&
          e.payload.text === "trace now allowed" &&
          e.payload.level === "trace",
      ),
      "trace emitted after log level change",
    );
  },
);
test(
  "VSX extension APIs: debug, tasks, scm, comments, tests, auth, language status, and workspace folder updates",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, ({ method, params }) =>
      method === "showNotebook"
        ? { key: params.notebook.uri, viewColumn: 1 }
        : null,
    );
    const ext = await f.extension(
      "vsx-apis-test",
      { activationEvents: ["*"] },
      `const v = require("vscode");
exports.activate = async () => {
  const bp = new v.SourceBreakpoint(new v.Location(v.Uri.file("/app/main.rs"), new v.Position(10, 0)));
  v.debug.addBreakpoints([bp]);
  const debugReg = v.debug.registerDebugConfigurationProvider("lldb", {
    resolveDebugConfiguration: (f, c) => c,
  });
  const adapterReg = v.debug.registerDebugAdapterDescriptorFactory("lldb", {
    createDebugAdapterDescriptor: () => new v.DebugAdapterExecutable("lldb-dap", ["--arg"]),
  });

  const trackerEvents = [];
  const trackerReg = v.debug.registerDebugAdapterTrackerFactory("lldb", {
    createDebugAdapterTracker: () => ({
      onWillStartSession: () => trackerEvents.push("willStart"),
      onWillReceiveMessage: (msg) => trackerEvents.push("recv:" + msg.command),
      onDidSendMessage: (msg) => trackerEvents.push("send:" + msg.command),
      onWillStopSession: () => trackerEvents.push("willStop"),
      onExit: () => trackerEvents.push("exit"),
    }),
  });

  const debugEvents = [];
  v.debug.onDidStartDebugSession(s => debugEvents.push("start:" + s.name));
  v.debug.onDidChangeActiveDebugSession(s => debugEvents.push("active:" + (s ? s.name : "none")));
  v.debug.onDidTerminateDebugSession(s => debugEvents.push("term:" + s.name));
  await v.debug.startDebugging(undefined, { type: "lldb", name: "Test Session" });
  const activeSessionBefore = v.debug.activeDebugSession;
  const protoBp = await activeSessionBefore?.getDebugProtocolBreakpoint(v.debug.breakpoints[0]);
  await activeSessionBefore?.customRequest("evaluate", { expression: "1+1" });
  await v.debug.stopDebugging(activeSessionBefore);
  const activeSessionAfter = v.debug.activeDebugSession;

  const taskReg = v.tasks.registerTaskProvider("cargo", {
    provideTasks: () => [
      new v.Task(
        { type: "cargo", task: "build" },
        v.TaskScope.Workspace,
        "build",
        "cargo",
        new v.ShellExecution("cargo build")
      ),
    ],
  });
  const tasks = await v.tasks.fetchTasks({ type: "cargo" });

  const taskEvents = [];
  v.tasks.onDidStartTask(e => taskEvents.push("startTask"));
  v.tasks.onDidStartTaskProcess(e => taskEvents.push("startProc"));
  v.tasks.onDidEndTaskProcess(e => taskEvents.push("endProc"));
  v.tasks.onDidEndTask(e => taskEvents.push("endTask"));
  const execution = await v.tasks.executeTask(tasks[0]);
  const taskExecsBefore = v.tasks.taskExecutions.length;
  execution.terminate();
  const taskExecsAfter = v.tasks.taskExecutions.length;
  const inCustomExec = v.tasks.inCustomExecution();
  const buildGroup = v.TaskGroup.Build;

  let customPtyCalled = false;
  const customTask = new v.Task(
    { type: "custom" },
    v.TaskScope.Workspace,
    "custom-task",
    "custom",
    new v.CustomExecution(async () => {
      customPtyCalled = true;
      return {
        onDidWrite: new v.EventEmitter().event,
        onDidClose: (fn) => fn(0),
        open: () => {},
        close: () => {},
      };
    })
  );
  const customExec = await v.tasks.executeTask(customTask);
  customExec.terminate();

  const scm = v.scm.createSourceControl("git-test", "Git Test", v.Uri.file("/app"));
  const group = scm.createResourceGroup("staged", "Staged Changes");
  const scmDecorations = new v.SourceControlResourceDecorations({ faded: true, tooltip: "Ignored" });
  const scmInputChanges = [];
  scm.inputBox.onDidChange(val => scmInputChanges.push(val));
  scm.inputBox.value = "feat: initial commit";
  const isResGroup = group instanceof v.SourceControlResourceGroup;
  scm.quickDiffProvider = {
    provideOriginalResource: (uri) => v.Uri.file("/app/original/main.rs"),
  };
  const originalUri = await v.commands.executeCommand("vscode.executeQuickDiffProvider", v.Uri.file("/app/main.rs"));

  const comments = v.comments.createCommentController("review", "Code Review");
  comments.reactionHandler = async (comment, reaction) => {};
  const thread = comments.createCommentThread(v.Uri.file("/app/main.rs"), new v.Range(0, 0, 1, 0), []);
  thread.comments = [{ author: { name: "Reviewer" }, body: new v.MarkdownString("Looks good!"), mode: v.CommentMode.Preview }];
  const threadHasUpdatedComments = thread.comments.length === 1 && thread.comments[0].author.name === "Reviewer";

  const testCtrl = v.tests.createTestController("runner", "Rust Tests");
  const testItem = testCtrl.createTestItem("test-1", "test_addition", v.Uri.file("/app/main.rs"));
  const parentTest = testCtrl.createTestItem("parent-1", "TestSuite", v.Uri.file("/app/main.rs"));
  parentTest.children.add(testItem);
  const childParentMatches = testItem.parent === parentTest;
  let iteratedChildId = "";
  for (const [id, child] of parentTest.children) {
    iteratedChildId = id;
  }
  testCtrl.items.add(parentTest);
  const testRunProfile = testCtrl.createRunProfile("Coverage", v.TestRunProfileKind.Coverage, () => {});
  const testRun = testCtrl.createTestRun(new v.TestRunRequest([parentTest], [], testRunProfile), "Coverage Run");
  let testRunDisposed = false;
  testRun.onDidDispose(() => { testRunDisposed = true; });
  const fileCoverage = new v.FileCoverage(v.Uri.file("/app/main.rs"), new v.StatementCoverage(1, new v.Range(0, 0, 0, 10)));
  testRun.addCoverage(fileCoverage);
  testRun.end();
  const diffMsg = v.TestMessage.diff("Values differ", "expected", "actual");

  v.authentication.registerAuthenticationProvider("mock-auth", "Mock", {
    getSessions: async (scopes) => scopes.includes("write") ? [] : [{ id: "s1", accessToken: "token123", account: { id: "u1", label: "Developer" }, scopes: ["repo"] }],
    createSession: async (scopes) => ({ id: "s2", accessToken: "token456", account: { id: "u1", label: "Developer" }, scopes }),
  });
  const session = await v.authentication.getSession("mock-auth", ["repo"]);
  const sessionCreated = await v.authentication.getSession("mock-auth", ["write"], { createIfNone: true });

  const langStatus = v.languages.createLanguageStatusItem("status-1", "rust");
  const codeActionReg = v.languages.registerCodeActionProvider("rust", { provideCodeActions: () => [] });
  const colorReg = v.languages.registerDocumentColorProvider("css", { provideDocumentColors: () => [] });

  const folderChanges = [];
  v.workspace.onDidChangeWorkspaceFolders(e => folderChanges.push(e));
  v.workspace.updateWorkspaceFolders(1, 0, { uri: v.Uri.file("/extra"), name: "extra" });

  const envLevelChanges = [];
  v.env.onDidChangeLogLevel(lvl => envLevelChanges.push(lvl));
  v.env.logLevel = v.LogLevel.Debug;

  const l10nFormatted = v.l10n.t("Hello {name}!", { name: "Devyy" });
  const nbCtrl = v.notebooks.createNotebookController("nb-1", "jupyter", "Jupyter");
  const nbData = new v.NotebookData([
    new v.NotebookCellData(v.NotebookCellKind.Code, "1 + 1", "python"),
  ]);
  const nbOutput = new v.NotebookCellOutput([v.NotebookCellOutputItem.text("hello")]);
  const nbSummary = new v.NotebookCellExecutionSummary(1, true);

  const cellEvents = [];
  v.notebooks.onDidChangeNotebookCellExecutionState(e => cellEvents.push(e.state));
  const cell = nbData.cells[0];
  const cellExec = nbCtrl.createNotebookCellExecution(cell);
  cellExec.executionOrder = 42;
  cellExec.start();
  cellExec.replaceOutput(nbOutput);
  cellExec.end(true);
  const nbStatusBarItem = new v.NotebookCellStatusBarItem("Python 3.11", v.NotebookCellStatusBarAlignment.Right);

  const snippet = new v.SnippetString("console.log(")
    .appendPlaceholder("val")
    .appendChoice(["1", "2"])
    .appendVariable("CLIPBOARD", "default")
    .value;
  const snippetEdit = new v.SnippetTextEdit(new v.Range(0, 0, 0, 0), new v.SnippetString("hi"));
  const editMetadata = new v.WorkspaceEditMetadata({ needsConfirmation: true, label: "Refactor" });

  const decoReg = v.window.registerFileDecorationProvider({
    provideFileDecoration: (uri) => ({ badge: "M", tooltip: "Modified" }),
  });
  const termProfReg = v.window.registerTerminalProfileProvider("custom-term", {
    provideTerminalProfile: () => new v.TerminalProfile({ name: "Custom" }),
  });
  const linkReg = v.window.registerTerminalLinkProvider({
    provideTerminalLinks: () => [],
    handleTerminalLink: () => {},
  });
  const timelineReg = v.workspace.registerTimelineProvider("git", {
    provideTimeline: () => ({ items: [] }),
  });
  const sbItem = v.window.createStatusBarItem(v.StatusBarAlignment.Right, 100);
  sbItem.accessibilityInformation = { label: "Status info", role: "status" };
  const testDecoType = v.window.createTextEditorDecorationType({
    backgroundColor: "red",
    isWholeLine: true,
  });
  const hasDecoType = Boolean(testDecoType && testDecoType.key);
  const allCmds = await v.commands.getCommands(true);
  const hasOpenWorkspaceSettings = allCmds.includes("workbench.action.openWorkspaceSettings");
  const hasReloadWindow = allCmds.includes("workbench.action.reloadWindow");
  const testPanel = v.window.createWebviewPanel("test-view", "Test Title", v.ViewColumn.One, { retainContextWhenHidden: true });
  const untitledDoc = await v.workspace.openUntitledTextDocument({ language: "rust", content: "// untitled test" });
  const formatReg = v.languages.registerDocumentFormattingProvider("rust", {
    provideDocumentFormattingEdits: () => [],
  });
  const nbMatchScore = v.languages.match({ notebookType: "jupyter-notebook" }, { uri: v.Uri.file("/app/nb.ipynb"), notebookType: "jupyter-notebook" });
  let fsOverwriteThrows = false;
  const testFileUri = v.Uri.file(v.workspace.workspaceFolders[0].uri.fsPath + "/overwrite-test.txt");
  try {
    await v.workspace.fs.writeFile(testFileUri, Buffer.from("hello"));
    await v.workspace.fs.writeFile(testFileUri, Buffer.from("world"), { overwrite: false });
  } catch (err) {
    fsOverwriteThrows = err && (err.name === "FileSystemError" || err.code === "FileExists");
  }

  const tabNb = new v.TabInputNotebook(v.Uri.file("/app/nb.ipynb"), "jupyter-notebook");
  const tabNbDiff = new v.TabInputNotebookDiff(v.Uri.file("/app/a.ipynb"), v.Uri.file("/app/b.ipynb"), "jupyter-notebook");
  const tabTerm = new v.TabInputTerminal();
  const tabMerge = new v.TabInputTextMerge(v.Uri.file("/app/base"), v.Uri.file("/app/1"), v.Uri.file("/app/2"), v.Uri.file("/app/res"));

  const dropEdit = new v.DocumentDropEdit("dropped text");
  const pasteKind = new v.DocumentDropOrPasteEditKind("text.plain");
  const pasteEdit = new v.DocumentPasteEdit("pasted text", "Paste Text", pasteKind);
  const langConfigReg = v.languages.setLanguageConfiguration("rust", { comments: { lineComment: "//" } });
  const dropReg = v.languages.registerDocumentDropEditProvider("rust", { provideDocumentDropEdits: () => dropEdit });
  const pasteReg = v.languages.registerDocumentPasteEditProvider("rust", { provideDocumentPasteEdits: () => [pasteEdit] });
  const evalReg = v.languages.registerEvaluatableExpressionProvider("rust", {
    provideEvaluatableExpression: () => new v.EvaluatableExpression(new v.Range(0, 0, 0, 5), "x"),
  });

  const nbSerReg = v.workspace.registerNotebookSerializer("jupyter-notebook", {
    deserializeNotebook: async (content) => new v.NotebookData([]),
    serializeNotebook: async (data) => Buffer.from("{}"),
  });
  const openedNb = await v.workspace.openNotebookDocument(v.Uri.file("/app/test.ipynb"), nbData);
  const nbEditor = await v.window.showNotebookDocument(openedNb);
  nbCtrl.updateNotebookAffinity(openedNb, v.NotebookControllerAffinity.Preferred);
  const nbAffinityPreferred = nbCtrl.affinities?.get(openedNb) === v.NotebookControllerAffinity.Preferred;

  const models = await v.lm.selectChatModels({ vendor: "copilot" });
  const tokenCount = await models[0]?.countTokens("hello world");
  const chatPart = v.chat.createChatParticipant("devyy.assistant", async (req, ctx, resp) => {});
  const chatVarReg = v.chat.registerChatVariableResolver("file", "Current file", "Current open file", () => []);
  const chatSessionReg = v.chat.registerChatSessionItemProvider("codex-session", {
    provideChatSessionItems: () => [],
  });
  const chatResponseReg = v.chat.registerChatResponseProvider("codex-response", {});
  const interactiveReg = v.interactive.registerInteractiveEditorSessionProvider({});

  const refReg = v.languages.registerReferenceProvider("rust", {
    provideReferences: (doc, pos, ctx) => [new v.Location(doc.uri, new v.Range(pos, pos))],
  });
  const codeLensReg = v.languages.registerCodeLensProvider("rust", {
    provideCodeLenses: (doc) => [new v.CodeLens(new v.Range(0, 0, 0, 0), { title: "Run", command: "test.run" })],
  });
  const inlayReg = v.languages.registerInlayHintsProvider("rust", {
    provideInlayHints: (doc, range) => [new v.InlayHint(new v.Position(0, 0), ": i32", v.InlayHintKind.Type)],
  });
  const wsSymbolReg = v.languages.registerWorkspaceSymbolProvider({
    provideWorkspaceSymbols: (query) => [new v.SymbolInformation("mainSymbol", v.SymbolKind.Function, "main", new v.Location(v.Uri.file("/app/main.rs"), new v.Range(0, 0, 0, 10)))],
  });

  const testDoc = await v.workspace.openTextDocument({ language: "rust", content: "fn main() {}" });
  const refResults = await v.commands.executeCommand("vscode.executeReferenceProvider", testDoc.uri, new v.Position(0, 3));
  const lensResults = await v.commands.executeCommand("vscode.executeCodeLensProvider", testDoc.uri);
  const inlayResults = await v.commands.executeCommand("vscode.executeInlayHintProvider", testDoc.uri, new v.Range(0, 0, 1, 0));
  const wsSymbolResults = await v.commands.executeCommand("vscode.executeWorkspaceSymbolProvider", "main");

  const callItem = new v.CallHierarchyItem(v.SymbolKind.Function, "main", "fn main()", testDoc.uri, new v.Range(0, 0, 0, 14), new v.Range(0, 3, 0, 7));
  const incomingCall = new v.CallHierarchyIncomingCall(callItem, [new v.Range(1, 0, 1, 6)]);
  const callReg = v.languages.registerCallHierarchyProvider("rust", {
    prepareCallHierarchy: () => [callItem],
    provideCallHierarchyIncomingCalls: () => [incomingCall],
    provideCallHierarchyOutgoingCalls: () => [],
  });
  const foldReg = v.languages.registerFoldingRangeProvider("rust", {
    provideFoldingRanges: () => [new v.FoldingRange(0, 1)],
  });
  const renameReg = v.languages.registerRenameProvider("rust", {
    provideRenameEdits: (doc, pos, newName) => {
      const we = new v.WorkspaceEdit();
      we.replace(doc.uri, new v.Range(pos, pos), newName);
      return we;
    },
  });

  const prepCallResults = await v.commands.executeCommand("vscode.prepareCallHierarchy", testDoc.uri, new v.Position(0, 3));
  const foldResults = await v.commands.executeCommand("vscode.executeFoldingRangeProvider", testDoc.uri);
  const renameResults = await v.commands.executeCommand("vscode.executeDocumentRenameProvider", testDoc.uri, new v.Position(0, 3), "new_main");
  const trustGranted = await v.workspace.requestWorkspaceTrust();
  const chatResponse = await models[0]?.sendRequest([new v.LanguageModelChatMessage(1, "hi")]);
  const langMatchScore = v.languages.match("rust", testDoc);

  const cfg = v.workspace.getConfiguration("testconfig");
  const inspectedMissing = cfg.inspect("missingKey") === undefined;
  await cfg.update("settingA", "valueA");
  const inspectedSettingA = cfg.inspect("settingA");
  const hasInspectedSettingA = inspectedSettingA?.key === "testconfig.settingA" && inspectedSettingA?.globalValue === "valueA";

  const parentSessionObj = new v.DebugSession("parent-session-1", "lldb", "Parent", {}, undefined);
  const childSessionObj = new v.DebugSession("child-session-1", "lldb", "Child", {}, undefined);
  childSessionObj.parentSession = parentSessionObj;
  const childHasParentSession = childSessionObj.parentSession === parentSessionObj;

  const semEdit = new v.SemanticTokensEdit(0, 5, new Uint32Array([1, 2, 3]));
  const semEdits = new v.SemanticTokensEdits([semEdit], "res-1");
  const md = new v.MarkdownString("info", true);
  const diag = new v.Diagnostic(new v.Range(0, 0, 0, 1), "warn", v.DiagnosticSeverity.Warning);
  diag.source = "rustc";
  diag.code = "E0001";

  const extSelf = v.extensions.getExtension("test.vsx-apis-test");

  await v.commands.executeCommand("setContext", "vsx.apis.done", {
    hasBreakpoints: v.debug.breakpoints.length === 1,
    langMatchScore,
    fileTypeSymlink: v.FileType.SymbolicLink,
    filePermissionReadonly: v.FilePermission.Readonly,
    taskCount: tasks.length,
    debugEvents,
    activeSessionBeforeName: activeSessionBefore?.name,
    activeSessionAfterUndefined: activeSessionAfter === undefined,
    taskEvents,
    taskExecsBefore,
    taskExecsAfter,
    childParentMatches,
    iteratedChildId,
    threadState: thread.state,
    threadCanReply: thread.canReply,
    threadIsTemplate: thread.isTemplate,
    commentApplicabilityCurrent: v.CommentThreadApplicability.Current,
    commentStatePublished: v.CommentState.Published,
    scmId: scm.id,
    hasThread: !!thread,
    hasTestItem: !!testCtrl.items.get("parent-1"),
    sessionToken: session?.accessToken,
    hasLangStatus: !!langStatus,
    folderCount: v.workspace.workspaceFolders?.length,
    folderChangesCount: folderChanges.length,
    workspaceName: v.workspace.name,
    relPath: v.workspace.asRelativePath("/extra/sub/file.txt", true),
    envLogLevel: v.env.logLevel,
    envLevelChanges,
    l10nResult: l10nFormatted,
    hasNbCtrl: !!nbCtrl,
    nbCellCount: nbData.cells.length,
    hasNbOutput: !!nbOutput.id && nbOutput.items.length === 1,
    nbSummarySuccess: nbSummary.success,
    viewColThree: v.ViewColumn.Three,
    codeActionTrigger: v.CodeActionTriggerKind.Invoke,
    sigHelpTrigger: v.SignatureHelpTriggerKind.TriggerCharacter,
    terminalExitReason: v.TerminalExitReason.Process,
    inlineTrigger: v.InlineCompletionTriggerKind.Automatic,
    snippetValue: snippet,
    hasSnippetEdit: !!snippetEdit.snippet,
    extKind: extSelf?.extensionKind,
    hasTabNb: tabNb.notebookType === "jupyter-notebook",
    hasTabNbDiff: tabNbDiff.notebookType === "jupyter-notebook",
    hasTabTerm: tabTerm instanceof v.TabInputTerminal,
    hasTabMerge: tabMerge.base.fsPath === ${JSON.stringify(path.resolve("/app/base"))},
    hasDropEdit: dropEdit.insertText === "dropped text",
    hasPasteEdit: pasteEdit.title === "Paste Text",
    hasOpenedNb: openedNb.notebookType === "jupyter-notebook" && openedNb.cellCount === 1,
    hasNbEditor: !!nbEditor.notebook,
    chatModelCount: models.length,
    tokenCount: tokenCount,
    hasChatPart: chatPart.id === "devyy.assistant",
    pasteTriggerAutomatic: v.DocumentPasteTriggerKind.Automatic,
    lmRoleUser: v.LanguageModelChatMessageRole.User,
    hasRefs: refResults.length === 1,
    hasCodeLenses: lensResults.length === 1 && lensResults[0].command.title === "Run",
    hasInlayHints: inlayResults.length === 1 && inlayResults[0].label === ": i32",
    hasCallHierarchy: prepCallResults.length === 1 && prepCallResults[0].name === "main",
    hasFolding: foldResults.length === 1 && foldResults[0].start === 0,
    hasRename: !!renameResults,
    isWorkspaceTrusted: v.workspace.isTrusted,
    trustGranted: trustGranted,
    hasChatResponseText: chatResponse instanceof v.LanguageModelChatResponse && !!chatResponse.text,
    hasSemEdits: semEdits.edits.length === 1 && semEdits.resultId === "res-1",
    hasMdThemeIcons: md.supportThemeIcons === true,
    diagSource: diag.source === "rustc",
    hasProtoBp: protoBp?.verified === true && protoBp?.id === bp.id,
    hasCoverage: fileCoverage?.uri?.fsPath === ${JSON.stringify(path.resolve("/app/main.rs"))} && fileCoverage?.statementCoverage?.executed === 1,
    cellExecutionStates: cellEvents,
    cellExecutionOrder: cell.executionSummary?.executionOrder,
    hasNbStatusBarItem: nbStatusBarItem.alignment === v.NotebookCellStatusBarAlignment.Right,
    inCustomExec: inCustomExec === false,
    buildGroupIsDefault: buildGroup.isDefault === false,
    scmInputChanges: scmInputChanges,
    isResGroup: isResGroup,
    customPtyCalled: customPtyCalled,
    sessionCreatedToken: sessionCreated?.accessToken,
    hasReactionHandler: typeof comments.reactionHandler === "function",
    trackerEvents,
    diffMsgHasExpected: diffMsg.expectedOutput === "expected",
    editMetadataNeedsConf: editMetadata.needsConfirmation === true,
    scmDecorationsFaded: scmDecorations.faded === true,
    hasOriginalUri: originalUri?.fsPath === ${JSON.stringify(path.resolve("/app/original/main.rs"))},
    hasUntitledDoc: untitledDoc?.languageId === "rust" && untitledDoc?.isUntitled === true,
    hasPanelRetainContext: testPanel.options?.retainContextWhenHidden === true,
    hasSbItemA11y: sbItem.accessibilityInformation?.label === "Status info",
    nbMatchScore,
    fsOverwriteThrows,
    threadHasUpdatedComments,
    testRunDisposed,
    nbAffinityPreferred,
    inspectedMissing,
    hasInspectedSettingA,
    childHasParentSession,
    indentActionNone: v.IndentAction.None,
    indentActionIndent: v.IndentAction.Indent,
    hasChatSessionReg: typeof chatSessionReg?.dispose === "function",
    hasChatResponseReg: typeof chatResponseReg?.dispose === "function",
    hasDecoType,
    hasOpenWorkspaceSettings,
    hasReloadWindow,
    hasCodeLensesAlias: typeof v.languages.registerCodeLensesProvider === "function",
    hasRefProvidersAlias: typeof v.languages.registerReferenceProviders === "function",
    hasWsSymbols: wsSymbolResults?.length === 1 && wsSymbolResults[0].name === "mainSymbol",
  });

  wsSymbolReg.dispose();
  testDecoType.dispose();
  chatSessionReg.dispose();
  chatResponseReg.dispose();
  testPanel.dispose();
  sbItem.dispose();
  formatReg.dispose();
  debugReg.dispose();
  adapterReg.dispose();
  trackerReg.dispose();
  taskReg.dispose();
  group.dispose();
  scm.dispose();
  thread.dispose();
  comments.dispose();
  testCtrl.dispose();
  langStatus.dispose();
  codeActionReg.dispose();
  colorReg.dispose();
  nbCtrl.dispose();
  decoReg.dispose();
  termProfReg.dispose();
  linkReg.dispose();
  timelineReg.dispose();
  langConfigReg.dispose();
  dropReg.dispose();
  pasteReg.dispose();
  evalReg.dispose();
  nbSerReg.dispose();
  chatPart.dispose();
  chatVarReg.dispose();
  interactiveReg.dispose();
  refReg.dispose();
  codeLensReg.dispose();
  inlayReg.dispose();
  callReg.dispose();
  foldReg.dispose();
  renameReg.dispose();
};`,
    );
    await f.request("initialize", {
      extensions: [ext],
      workspaceRoot: f.root,
      storageRoot: path.join(f.root, "state"),
    });

    const done = f.events.find(
      (e) => e.event === "context" && e.payload.key === "vsx.apis.done",
    )?.payload?.value;
    assert.ok(done, "Context vsx.apis.done should be set");
    assert.equal(
      done.hasBreakpoints,
      true,
      "Breakpoints added to debug namespace",
    );
    assert.equal(
      done.langMatchScore,
      10,
      "languages.match returns positive score for matching selector",
    );
    assert.equal(done.fileTypeSymlink, 64, "FileType.SymbolicLink is 64");
    assert.equal(
      done.filePermissionReadonly,
      1,
      "FilePermission.Readonly is 1",
    );
    assert.deepEqual(
      done.debugEvents,
      [
        "start:Test Session",
        "active:Test Session",
        "active:none",
        "term:Test Session",
      ],
      "Debug session lifecycle events fired in order",
    );
    assert.equal(
      done.activeSessionBeforeName,
      "Test Session",
      "Active debug session matches started session",
    );
    assert.equal(
      done.activeSessionAfterUndefined,
      true,
      "Active debug session cleared after stopDebugging",
    );
    assert.equal(
      done.taskCount,
      1,
      "Task provider registered and fetchTasks worked",
    );
    assert.deepEqual(
      done.taskEvents,
      [
        "startTask",
        "startProc",
        "endProc",
        "endTask",
        "startTask",
        "startProc",
        "endProc",
        "endTask",
      ],
      "Task execution lifecycle events fired in order",
    );
    assert.equal(
      done.taskExecsBefore,
      1,
      "tasks.taskExecutions tracks active execution",
    );
    assert.equal(
      done.taskExecsAfter,
      0,
      "execution.terminate() cleans up tasks.taskExecutions",
    );
    assert.equal(
      done.childParentMatches,
      true,
      "Hierarchical child TestItem has parent correctly set",
    );
    assert.equal(
      done.iteratedChildId,
      "test-1",
      "parent.children iterates [id, childItem]",
    );
    assert.equal(done.threadState, 0, "CommentThreadState.Unresolved is 0");
    assert.equal(done.threadCanReply, true, "CommentThread canReply is true");
    assert.equal(
      done.threadIsTemplate,
      false,
      "CommentThread isTemplate is false",
    );
    assert.equal(
      done.commentApplicabilityCurrent,
      0,
      "CommentThreadApplicability.Current is 0",
    );
    assert.equal(done.commentStatePublished, 0, "CommentState.Published is 0");
    assert.equal(done.scmId, "git-test", "Source control created");
    assert.equal(done.hasThread, true, "Comment thread created");
    assert.equal(
      done.hasTestItem,
      true,
      "Test item created and added to TestController",
    );
    assert.equal(
      done.sessionToken,
      "token123",
      "Authentication provider and getSession worked",
    );
    assert.equal(done.hasLangStatus, true, "createLanguageStatusItem worked");
    assert.equal(
      done.folderCount,
      2,
      "Workspace folder added via updateWorkspaceFolders",
    );
    assert.equal(
      done.folderChangesCount,
      1,
      "onDidChangeWorkspaceFolders event fired",
    );
    assert.equal(
      done.workspaceName,
      path.basename(f.root),
      "workspace.name matches active root",
    );
    assert.equal(
      done.relPath,
      path.join("extra", "sub", "file.txt"),
      "asRelativePath multi-root resolution",
    );
    assert.equal(done.envLogLevel, 2, "env.logLevel updated to Debug");
    assert.deepEqual(
      done.envLevelChanges,
      [2],
      "env.onDidChangeLogLevel event fired",
    );
    assert.equal(done.l10nResult, "Hello Devyy!", "l10n.t template formatting");
    assert.equal(
      done.hasNbCtrl,
      true,
      "notebooks.createNotebookController worked",
    );
    assert.equal(done.nbCellCount, 1, "NotebookData contains cells");
    assert.equal(done.hasNbOutput, true, "NotebookCellOutput constructed");
    assert.equal(
      done.nbSummarySuccess,
      true,
      "NotebookCellExecutionSummary constructed",
    );
    assert.equal(done.viewColThree, 3, "ViewColumn.Three is 3");
    assert.equal(
      done.codeActionTrigger,
      1,
      "CodeActionTriggerKind.Invoke is 1",
    );
    assert.equal(
      done.sigHelpTrigger,
      2,
      "SignatureHelpTriggerKind.TriggerCharacter is 2",
    );
    assert.equal(done.terminalExitReason, 2, "TerminalExitReason.Process is 2");
    assert.equal(
      done.inlineTrigger,
      1,
      "InlineCompletionTriggerKind.Automatic is 1",
    );
    assert.equal(
      done.snippetValue,
      "console.log(${1:val}${2|1,2|}${CLIPBOARD:default}",
      "SnippetString format",
    );
    assert.equal(done.hasSnippetEdit, true, "SnippetTextEdit initialized");
    assert.equal(done.extKind, 1, "Extension kind defaults to 1 (UI)");
    assert.equal(done.hasTabNb, true, "TabInputNotebook initialized");
    assert.equal(done.hasTabNbDiff, true, "TabInputNotebookDiff initialized");
    assert.equal(done.hasTabTerm, true, "TabInputTerminal initialized");
    assert.equal(done.hasTabMerge, true, "TabInputTextMerge initialized");
    assert.equal(done.hasDropEdit, true, "DocumentDropEdit initialized");
    assert.equal(done.hasPasteEdit, true, "DocumentPasteEdit initialized");
    assert.equal(done.hasOpenedNb, true, "openNotebookDocument succeeded");
    assert.equal(done.hasNbEditor, true, "showNotebookDocument succeeded");
    assert.equal(
      done.chatModelCount,
      1,
      "selectChatModels matched copilot vendor",
    );
    assert.equal(
      done.tokenCount,
      3,
      "countTokens computed ~3 tokens for 'hello world'",
    );
    assert.equal(done.hasChatPart, true, "createChatParticipant registered");
    assert.equal(
      done.pasteTriggerAutomatic,
      0,
      "DocumentPasteTriggerKind.Automatic is 0",
    );
    assert.equal(done.lmRoleUser, 1, "LanguageModelChatMessageRole.User is 1");
    assert.equal(
      done.hasRefs,
      true,
      "vscode.executeReferenceProvider executed",
    );
    assert.equal(
      done.hasCodeLenses,
      true,
      "vscode.executeCodeLensProvider executed",
    );
    assert.equal(
      done.hasInlayHints,
      true,
      "vscode.executeInlayHintProvider executed",
    );
    assert.equal(
      done.hasCallHierarchy,
      true,
      "vscode.prepareCallHierarchy executed",
    );
    assert.equal(
      done.hasFolding,
      true,
      "vscode.executeFoldingRangeProvider executed",
    );
    assert.equal(
      done.hasRename,
      true,
      "vscode.executeDocumentRenameProvider executed",
    );
    assert.equal(done.isWorkspaceTrusted, true, "workspace.isTrusted is true");
    assert.equal(
      done.trustGranted,
      true,
      "workspace.requestWorkspaceTrust resolved true",
    );
    assert.equal(
      done.hasChatResponseText,
      true,
      "LanguageModelChatResponse instantiated with stream/text",
    );
    assert.equal(done.hasSemEdits, true, "SemanticTokensEdits constructed");
    assert.equal(
      done.hasMdThemeIcons,
      true,
      "MarkdownString supportThemeIcons is true",
    );
    assert.equal(done.diagSource, true, "Diagnostic source field populated");
    assert.equal(
      done.hasProtoBp,
      true,
      "DebugProtocolBreakpoint verified from session",
    );
    assert.equal(
      done.hasCoverage,
      true,
      "FileCoverage and StatementCoverage constructed and added",
    );
    assert.deepEqual(
      done.cellExecutionStates,
      [3, 1],
      "Notebook cell execution state transitions Executing -> Idle",
    );
    assert.equal(
      done.cellExecutionOrder,
      42,
      "Notebook cell executionSummary contains executionOrder",
    );
    assert.equal(
      done.hasNbStatusBarItem,
      true,
      "NotebookCellStatusBarItem initialized with alignment",
    );
    assert.equal(
      done.inCustomExec,
      true,
      "tasks.inCustomExecution returns false",
    );
    assert.equal(
      done.buildGroupIsDefault,
      true,
      "TaskGroup.Build isDefault is false",
    );
    assert.deepEqual(
      done.scmInputChanges,
      ["feat: initial commit"],
      "SCM inputBox onDidChange fired on value assignment",
    );
    assert.equal(
      done.isResGroup,
      true,
      "SCM resource group is an instance of SourceControlResourceGroup",
    );
    assert.equal(
      done.customPtyCalled,
      true,
      "CustomExecution invokes callback with definition",
    );
    assert.equal(
      done.sessionCreatedToken,
      "token456",
      "getSession with createIfNone creates and returns new session",
    );
    assert.equal(
      done.hasReactionHandler,
      true,
      "CommentController supports reactionHandler",
    );
    assert.deepEqual(
      done.trackerEvents,
      ["willStart", "recv:evaluate", "send:evaluate", "willStop", "exit"],
      "DebugAdapterTracker lifecycle and message events captured",
    );
    assert.equal(
      done.diffMsgHasExpected,
      true,
      "TestMessage.diff constructs diff with expected and actual outputs",
    );
    assert.equal(
      done.editMetadataNeedsConf,
      true,
      "WorkspaceEditMetadata initialized with confirmation options",
    );
    assert.equal(
      done.scmDecorationsFaded,
      true,
      "SourceControlResourceDecorations supports faded and tooltip",
    );
    assert.equal(
      done.hasOriginalUri,
      true,
      "vscode.executeQuickDiffProvider resolves original resource URI from SCM provider",
    );
    assert.equal(
      done.hasUntitledDoc,
      true,
      "workspace.openUntitledTextDocument creates untitled document with specified language",
    );
    assert.equal(
      done.hasPanelRetainContext,
      true,
      "WebviewPanel options correctly retainContextWhenHidden",
    );
    assert.equal(
      done.hasSbItemA11y,
      true,
      "StatusBarItem supports accessibilityInformation",
    );
    assert.equal(
      done.nbMatchScore,
      10,
      "languages.match matches selector with notebookType",
    );
    assert.equal(
      done.fsOverwriteThrows,
      true,
      "workspace.fs.writeFile throws FileExists error when overwrite is false",
    );
    assert.equal(
      done.threadHasUpdatedComments,
      true,
      "thread.comments assignment and retrieval works",
    );
    assert.equal(
      done.testRunDisposed,
      true,
      "testRun.onDidDispose fires when test run ends",
    );
    assert.equal(
      done.nbAffinityPreferred,
      true,
      "NotebookController.updateNotebookAffinity records affinity",
    );
    assert.equal(
      done.inspectedMissing,
      true,
      "workspace.getConfiguration().inspect returns undefined for missing key",
    );
    assert.equal(
      done.hasInspectedSettingA,
      true,
      "workspace.getConfiguration().inspect returns key and global values",
    );
    assert.equal(
      done.childHasParentSession,
      true,
      "DebugSession supports parentSession hierarchy",
    );
    assert.equal(done.indentActionNone, 0, "vscode.IndentAction.None is 0");
    assert.equal(done.indentActionIndent, 1, "vscode.IndentAction.Indent is 1");
    assert.equal(
      done.hasChatSessionReg,
      true,
      "chat.registerChatSessionItemProvider is a function and returns Disposable",
    );
    assert.equal(
      done.hasChatResponseReg,
      true,
      "chat.registerChatResponseProvider is a function and returns Disposable",
    );
    assert.equal(
      done.hasDecoType,
      true,
      "window.createTextEditorDecorationType creates decoration type with key",
    );
    assert.equal(
      done.hasOpenWorkspaceSettings,
      true,
      "commands includes workbench.action.openWorkspaceSettings",
    );
    assert.equal(
      done.hasReloadWindow,
      true,
      "commands includes workbench.action.reloadWindow",
    );
    assert.equal(
      done.hasCodeLensesAlias,
      true,
      "languages.registerCodeLensesProvider is an alias",
    );
    assert.equal(
      done.hasRefProvidersAlias,
      true,
      "languages.registerReferenceProviders is an alias",
    );
    assert.equal(
      done.hasWsSymbols,
      true,
      "vscode.executeWorkspaceSymbolProvider queries registered WorkspaceSymbolProvider",
    );
  },
);

test(
  "extension editor panels retain placement and Claude-style settings commands reach the workbench",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "placement",
      { activationEvents: ["onStartupFinished"] },
      `
    const v = require('vscode'); let panel, firstTab;
    const changes = [];
    exports.activate = () => {
      v.window.tabGroups.onDidChangeTabs(event =>
        changes.push([event.opened.length, event.changed.length, event.closed.length]));
      v.commands.registerCommand('placement.panel', () => {
        panel = v.window.createWebviewPanel('preview', 'Preview', { viewColumn: 2, preserveFocus: true }, { enableScripts: true });
        panel.webview.html = '<h1>Preview</h1>';
        return { column: panel.viewColumn, visible: panel.visible, viewType: panel.viewType };
      });
      v.commands.registerCommand('placement.tabs', () => {
        const { activeTab } = v.window.tabGroups.activeTabGroup;
        const sameHandle = firstTab === activeTab;
        firstTab ??= activeTab;
        return {
          label: activeTab?.label, viewType: activeTab?.input.viewType,
          webview: activeTab?.input instanceof v.TabInputWebview,
          custom: activeTab?.input instanceof v.TabInputCustom,
          resource: activeTab?.input.uri?.toString(),
          sameHandle, changes: changes.splice(0),
        };
      });
      v.commands.registerCommand('placement.close', () => v.window.tabGroups.close(firstTab, true));
      v.window.registerCustomEditorProvider('preview.custom', {
        openCustomDocument: uri => ({ uri, dispose() {} }),
        resolveCustomEditor: (_doc, panel) => { panel.webview.html = '<h1>Custom</h1>'; },
      });
      v.commands.registerCommand('placement.reveal', () => panel.reveal(1, false));
      v.commands.registerCommand('placement.settings', async () => {
        await v.commands.executeCommand('workbench.action.focusFirstEditorGroup');
        await v.commands.executeCommand('workbench.action.openSettings', 'claudeCode.useTerminal');
        return true;
      });
    };
  `,
    );
    await f.request("initialize", {
      extensions: [ext],
      storageRoot: path.join(f.root, "state"),
    });
    assert.deepEqual(await f.request("command", { id: "placement.panel" }), {
      column: 2,
      visible: true,
      viewType: "preview",
    });
    const panel = f.events.find(
      (e) => e.event === "webview" && e.payload.title === "Preview",
    ).payload;
    assert.equal(panel.viewKind, "panel");
    assert.equal(panel.viewColumn, 2);
    assert.equal(panel.preserveFocus, true);
    assert.equal(panel.viewType, "preview");
    const input = {
      key: "devyy:webview:" + panel.id,
      label: panel.title,
      viewType: panel.viewType,
      order: 0,
    };
    const reportTabs = (inputs, active = inputs[0]?.key) =>
      f.request("editorState", { webviewTabs: inputs, activeTabKey: active });
    await reportTabs([input]);
    assert.deepEqual(await f.request("command", { id: "placement.tabs" }), {
      label: "Preview",
      viewType: "preview",
      webview: true,
      custom: false,
      sameHandle: false,
      changes: [[1, 0, 0]],
    });
    await reportTabs([{ ...input, label: "Renamed" }]);
    await reportTabs([{ ...input, label: "Renamed" }]);
    assert.deepEqual(await f.request("command", { id: "placement.tabs" }), {
      label: "Renamed",
      viewType: "preview",
      webview: true,
      custom: false,
      sameHandle: true,
      changes: [[0, 1, 0]],
    });
    const closing = f.request("command", { id: "placement.close" });
    const close = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" && payload.method === "closeTabs",
    );
    assert.deepEqual(close.params, { tabs: [input.key], preserveFocus: true });
    await reportTabs([]);
    await f.request("workbenchResponse", { id: close.id, result: true });
    assert.equal(await closing, true);
    await f.request("command", {
      id: "vscode.openWith",
      args: ["file:///example.custom", "preview.custom"],
    });
    const customPanel = f.events.find(
      (e) => e.event === "webview" && e.payload.viewType === "preview.custom",
    ).payload;
    assert.equal(customPanel.resourceUri, "file:///example.custom");
    await reportTabs([
      {
        ...input,
        key: "devyy:webview:" + customPanel.id,
        label: customPanel.title,
        viewType: customPanel.viewType,
        resourceUri: customPanel.resourceUri,
      },
    ]);
    assert.deepEqual(await f.request("command", { id: "placement.tabs" }), {
      label: "example.custom",
      viewType: "preview.custom",
      webview: false,
      custom: true,
      resource: "file:///example.custom",
      sameHandle: false,
      changes: [
        [0, 0, 1],
        [1, 0, 0],
      ],
    });
    await f.request("command", { id: "placement.reveal" });
    assert.ok(
      f.events.some(
        (e) =>
          e.event === "focusWebview" &&
          e.payload.id === panel.id &&
          e.payload.preserveFocus === false,
      ),
    );
    const settings = f.request("command", { id: "placement.settings" });
    const nextRequest = async (method) => {
      for (let i = 0; i < 200; i++) {
        const event = f.events.find(
          (e) => e.event === "workbenchRequest" && e.payload.method === method,
        );
        if (event) return event.payload;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw Error("Missing workbench request: " + method);
    };
    const focus = await nextRequest("executeBuiltin");
    assert.equal(focus.params.command, "focus-editor");
    await f.request("workbenchResponse", { id: focus.id, result: null });
    const open = await nextRequest("openSettings");
    assert.equal(open.params.query, "claudeCode.useTerminal");
    await f.request("workbenchResponse", { id: open.id, result: null });
    assert.equal(await settings, true);
  },
);

test("notebook and diff tabs expose their resources and close targets", async (t) => {
  const f = await fixture(t);
  const ext = await f.extension(
    "tab-inputs",
    { activationEvents: ["*"] },
    `
    const v = require('vscode');
    let captured, initialCell, replacedCell;
    const events = [];
    const edits = [];
    const structuralChanges = [];
    exports.activate = () => {
      v.workspace.onDidChangeNotebookDocument(({cellChanges}) => {
        for (const change of cellChanges)
          if (change.document) edits.push(change.document.getText());
      });
      v.workspace.onDidChangeNotebookDocument(({contentChanges}) => {
        for (const {range, addedCells, removedCells} of contentChanges)
          structuralChanges.push([range.start, range.end, addedCells.length, removedCells.length]);
      });
      v.commands.registerCommand('tabs.edits', () => edits);
      const controller = v.notebooks.createNotebookController('fixture', 'fixture-cells', 'Fixture', async ([cell]) => {
        const run = controller.createNotebookCellExecution(cell);
        run.start();
        const output = new v.NotebookCellOutput([v.NotebookCellOutputItem.stdout('Running ')]);
        await run.replaceOutput(output);
        await new Promise(resolve => setTimeout(resolve, 25));
        await run.appendOutputItems(v.NotebookCellOutputItem.stdout(cell.document.getText()), output);
        await run.appendOutput(new v.NotebookCellOutput([v.NotebookCellOutputItem.json({ ok: true })]));
        run.end(true);
      });
      v.window.tabGroups.onDidChangeTabs(({opened, closed, changed}) =>
        events.push([opened.length, closed.length, changed.length]));
      v.commands.registerCommand('tabs.notebook', async () => {
        const doc = await v.workspace.openNotebookDocument(v.Uri.joinPath(v.workspace.workspaceFolders[0].uri, 'before.cells'));
        const editor = await v.window.showNotebookDocument(doc);
        initialCell = doc.cellAt(0);
        return {text: editor.notebook.cellAt(0).document.getText(), sameEditor: editor === v.window.activeNotebookEditor};
      });
      v.commands.registerCommand('tabs.structure', () => ({
        index: initialCell.index,
        sameCell: initialCell.notebook.cellAt(initialCell.index) === initialCell,
        uri: initialCell.document.uri.toString(),
        closed: initialCell.document.isClosed,
        changes: structuralChanges.splice(0),
      }));
      v.commands.registerCommand('tabs.insert', async index => {
        const edit = new v.WorkspaceEdit();
        edit.set(initialCell.notebook.uri, [v.NotebookEdit.insertCells(index, [
          new v.NotebookCellData(v.NotebookCellKind.Code, 'from extension', 'python'),
        ])]);
        return v.workspace.applyEdit(edit);
      });
      v.commands.registerCommand('tabs.replace', async (index, replacement, invalid) => {
        const doc = initialCell.notebook;
        const cell = doc.cellAt(index);
        const range = new v.NotebookRange(index, index + 1);
        const edit = new v.WorkspaceEdit();
        const edits = [replacement === null ? v.NotebookEdit.deleteCells(range) :
          v.NotebookEdit.replaceCells(range, [new v.NotebookCellData(v.NotebookCellKind.Code, replacement, 'python')])];
        if (invalid) edits.push(v.NotebookEdit.deleteCells(new v.NotebookRange(40, 41)));
        edit.set(doc.uri, edits);
        const applied = await v.workspace.applyEdit(edit);
        if (applied) replacedCell = cell;
        return {applied, index: cell.index, closed: cell.document.isClosed};
      });
      v.commands.registerCommand('tabs.restored', () => ({
        sameCell: replacedCell.notebook.cellAt(0) === replacedCell,
        sameDocument: v.workspace.textDocuments.includes(replacedCell.document),
        closed: replacedCell.document.isClosed,
      }));
      v.commands.registerCommand('tabs.insertPair', async () => {
        const doc = initialCell.notebook;
        const edit = new v.WorkspaceEdit();
        edit.set(doc.uri, [0, doc.cellCount].map(index => v.NotebookEdit.insertCells(index, [
          new v.NotebookCellData(v.NotebookCellKind.Markup, String(index), 'markdown'),
        ])));
        return v.workspace.applyEdit(edit);
      });
      v.commands.registerCommand('tabs.mixed', async invalid => {
        const doc = initialCell.notebook;
        const edit = new v.WorkspaceEdit();
        edit.set(doc.uri, [v.NotebookEdit.insertCells(invalid ? 99 : 0, [
          new v.NotebookCellData(v.NotebookCellKind.Markup, 'mixed insertion', 'markdown'),
        ])]);
        edit.insert(initialCell.document.uri, new v.Position(0, 0), 'cell: ');
        edit.insert(v.Uri.parse('memory:/mixed.txt'), new v.Position(0, 0), 'file: ');
        return v.workspace.applyEdit(edit);
      });
      v.commands.registerCommand('tabs.cellSources', () =>
        initialCell.notebook.getCells().map(cell => cell.document.getText()));
      v.commands.registerCommand('tabs.withFiles', async mode => {
        const doc = initialCell.notebook;
        const folder = v.workspace.workspaceFolders[0].uri;
        const created = v.Uri.joinPath(folder, 'notebook-companion.tmp');
        const renamed = v.Uri.joinPath(folder, 'notebook-companion.txt');
        const edit = new v.WorkspaceEdit();
        edit.set(doc.uri, [v.NotebookEdit.insertCells(0, [
          new v.NotebookCellData(v.NotebookCellKind.Markup, 'companion', 'markdown'),
        ])]);
        if (mode === "fail") {
          edit.createFile(v.Uri.joinPath(folder, 'before-failure.txt'));
          edit.deleteFile(v.Uri.joinPath(folder, 'missing.txt'));
          edit.createFile(v.Uri.joinPath(folder, 'after-failure.txt'));
        }
        else {
          edit.createFile(created);
          edit.renameFile(created, renamed);
          edit.deleteFile(v.Uri.joinPath(folder, 'obsolete.txt'));
        }
        return v.workspace.applyEdit(edit);
      });
      v.commands.registerCommand('tabs.orderedFiles', async () => {
        const folder = v.workspace.workspaceFolders[0].uri;
        const created = v.Uri.joinPath(folder, 'ordered-created.txt');
        const destination = v.Uri.joinPath(folder, 'ordered-destination.txt');
        const notebook = v.Uri.joinPath(folder, 'ordered.cells');
        const edit = new v.WorkspaceEdit();
        edit.createFile(created);
        edit.insert(created, new v.Position(0, 0), 'created text');
        edit.renameFile(v.Uri.joinPath(folder, 'ordered-source.txt'), destination);
        edit.insert(destination, new v.Position(0, 4), ' edited');
        edit.insert(created, new v.Position(0, 12), ' again');
        edit.renameFile(v.Uri.joinPath(folder, 'ordered-original.cells'), notebook);
        edit.set(notebook, [v.NotebookEdit.insertCells(0, [
          new v.NotebookCellData(v.NotebookCellKind.Markup, 'edited after rename', 'markdown'),
        ])]);
        return v.workspace.applyEdit(edit);
      });
      v.commands.registerCommand('tabs.relocateLive', async (from, to) => {
        const edit = new v.WorkspaceEdit();
        if (to) {
          edit.renameFile(v.Uri.parse(from), v.Uri.parse(to));
          if (from.endsWith(".cells")) edit.set(v.Uri.parse(to), [v.NotebookEdit.insertCells(0, [
            new v.NotebookCellData(v.NotebookCellKind.Markup, 'edited live notebook', 'markdown'),
          ])]);
          else edit.insert(v.Uri.parse(to), new v.Position(0, 0), 'renamed: ');
        }
        else edit.deleteFile(v.Uri.parse(from));
        return v.workspace.applyEdit(edit);
      });
      v.commands.registerCommand('tabs.unified', async () => {
        const doc = initialCell.notebook;
        const uri = v.Uri.joinPath(v.workspace.workspaceFolders[0].uri, 'unified.txt');
        const edit = new v.WorkspaceEdit();
        edit.createFile(uri);
        edit.insert(uri, new v.Position(0, 0), 'workspace text');
        edit.set(doc.uri, [v.NotebookEdit.insertCells(0, [
          new v.NotebookCellData(v.NotebookCellKind.Markup, 'workspace cell', 'markdown'),
        ])]);
        return v.workspace.applyEdit(edit);
      });
      v.commands.registerCommand('tabs.inspect', () => {
        const tab = v.window.tabGroups.activeTabGroup.activeTab;
        const input = tab?.input;
        const sameHandle = captured === tab;
        captured = tab;
        return {label: tab?.label, input: input?.constructor.name, notebookType: input?.notebookType,
          uri: input?.uri?.toString(), original: input?.original?.toString(),
          modified: input?.modified?.toString(), sameHandle, events: events.splice(0)};
      });
      v.commands.registerCommand('tabs.close', () => v.window.tabGroups.close(captured));
      v.commands.registerCommand('tabs.diff', (left, right) => v.commands.executeCommand('vscode.diff', v.Uri.file(left), v.Uri.file(right), 'Changes'));
      v.commands.registerCommand('tabs.resources', () => v.workspace.notebookDocuments.map(document => document.uri.toString()));
      v.commands.registerCommand('tabs.read', async uri => (await v.workspace.openTextDocument(v.Uri.parse(uri))).getText());
    };
  `,
  );
  const serializer = await f.extension(
    "tab-serializer",
    {
      contributes: {
        notebooks: [
          { type: "fixture-cells", selector: [{ filenamePattern: "*.cells" }] },
        ],
      },
    },
    `
    const v = require('vscode');
    exports.activate = () => v.workspace.registerNotebookSerializer('fixture-cells', {
      deserializeNotebook: bytes => new v.NotebookData([
        new v.NotebookCellData(v.NotebookCellKind.Code, Buffer.from(bytes).toString(), 'python')
      ]),
      serializeNotebook: data => Buffer.from(JSON.stringify(data.cells.map(cell => ({
        source: cell.value,
        outputs: cell.outputs.map(output => output.items.map(item => Buffer.from(item.data).toString())),
      })))),
    });
  `,
  );
  const left = path.join(f.root, "before.cells");
  const right = path.join(f.root, "after.cells");
  const plainLeft = path.join(f.root, "before.txt");
  const plainRight = path.join(f.root, "after.txt");
  await Promise.all(
    [left, right, plainLeft, plainRight].map((file) =>
      writeFile(file, path.basename(file)),
    ),
  );
  const extensions = await f.request("initialize", {
    extensions: [ext, serializer],
    workspaceRoot: f.root,
    storageRoot: path.join(f.root, "state"),
  });
  assert.equal(
    extensions.find(({ id }) => id === serializer.id).status,
    "idle",
  );
  const report = (params) => f.request("editorState", params);
  const command = (id, args) => f.request("command", { id, args });
  const reply = (request, result) =>
    f.request("workbenchResponse", { id: request.id, result });
  const next = (method, except = undefined) =>
    waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" &&
        payload.method === method &&
        payload.id !== except,
    );
  const opening = command("tabs.notebook");
  const show = await next("showNotebook");
  const { notebook } = show.params;
  const firstId = notebook.cells[0].id;
  assert.deepEqual(notebook.cells, [
    {
      id: firstId,
      kind: 2,
      languageId: "python",
      text: "before.cells",
      outputs: [],
      running: false,
    },
  ]);
  const tab = {
    key: "notebook",
    uri: notebook.uri,
    notebookType: notebook.notebookType,
    label: notebook.label,
    order: 0,
    visible: true,
    viewColumn: 1,
  };
  await report({ notebookTabs: [tab], activeTabKey: tab.key });
  await reply(show, { key: tab.key, viewColumn: 1 });
  assert.deepEqual(await opening, { text: "before.cells", sameEditor: true });
  assert.deepEqual(await command("tabs.inspect"), {
    label: "before.cells",
    input: "TabInputNotebook",
    notebookType: "fixture-cells",
    uri: notebook.uri,
    sameHandle: false,
    events: [[1, 0, 0]],
  });
  await report({ notebookTabs: [tab], activeTabKey: tab.key });
  assert.equal((await command("tabs.inspect")).sameHandle, true);
  const identity = { uri: notebook.uri, session: notebook.session };
  assert.equal(notebook.canSave, true);
  assert.equal(notebook.runnable, true);
  await f.request("notebookEdit", {
    ...identity,
    cells: [{ id: firstId, text: "print(2)" }],
  });
  assert.deepEqual(await command("tabs.edits"), ["print(2)"]);
  assert.equal(
    await f.request("notebookRun", { ...identity, id: firstId }),
    true,
  );
  const output = await waitForHostEvent(
    f,
    ({ event, payload }) =>
      event === "notebookState" && payload.id === firstId && !payload.running,
  );
  assert.deepEqual(output.outputs, [
    { mime: "application/vnd.code.notebook.stdout", value: "Running print(2)" },
    { mime: "application/json", value: '{"ok":true}' },
  ]);
  assert.equal(output.running, false);
  assert.equal(await f.request("notebookSave", identity), true);
  const saved = await readFile(left, "utf8");
  assert.deepEqual(JSON.parse(saved), [
    {
      source: "print(2)",
      outputs: [["Running ", "print(2)"], ['{"ok":true}']],
    },
  ]);
  assert.equal(
    f.events.findLast(({ event }) => event === "notebookState").payload.dirty,
    false,
  );
  await f.request("notebookEdit", {
    ...identity,
    cells: [{ id: firstId, text: "unsaved draft" }],
  });
  await writeFile(left, "external change");
  await assert.rejects(f.request("notebookSave", identity), /changed on disk/);
  assert.equal(await readFile(left, "utf8"), "external change");
  await writeFile(left, saved);
  assert.equal(await f.request("notebookSave", identity), true);

  const beforeMove = await command("tabs.structure");
  const insertion = await f.request("notebookStructure", {
    ...identity,
    edit: { kind: "insert", after: firstId, cellKind: 1 },
  });
  const inserted = insertion.focusId;
  assert.notEqual(inserted, firstId);
  await f.request("notebookStructure", {
    ...identity,
    edit: { kind: "move", id: inserted, direction: -1 },
  });
  assert.deepEqual(await command("tabs.structure"), {
    ...beforeMove,
    index: 1,
    sameCell: true,
    closed: false,
    changes: [
      [1, 1, 1, 0],
      [1, 2, 0, 1],
      [0, 0, 1, 0],
    ],
  });
  const history = (kind) =>
    f.request("notebookStructure", { ...identity, edit: { kind } });
  const cellsInWorkbench = () =>
    f.events.findLast(({ event }) => event === "notebookStructure").payload
      .cells;
  assert.equal((await history("undo")).dirty, true);
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    [firstId, inserted],
  );
  await f.request("notebookEdit", {
    ...identity,
    cells: [{ id: inserted, text: "# Reordered" }],
  });
  assert.deepEqual(await history("undo"), {
    focusId: firstId,
    dirty: false,
    canUndo: false,
    canRedo: true,
  });
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    [firstId],
  );
  assert.equal((await history("redo")).focusId, inserted);
  assert.equal(cellsInWorkbench()[1].text, "# Reordered");
  assert.equal((await history("redo")).canRedo, false);
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    [inserted, firstId],
  );
  assert.equal(await command("tabs.insert", [99]), false);
  assert.equal(await command("tabs.insert", [0]), true);
  assert.deepEqual(await command("tabs.replace", [0, null, true]), {
    applied: false,
    index: 0,
    closed: false,
  });
  const reordered = f.events.findLast(
    ({ event }) => event === "notebookStructure",
  ).payload.cells;
  assert.deepEqual(
    reordered.map(({ text }) => text),
    ["from extension", "# Reordered", "unsaved draft"],
  );
  assert.equal(reordered[2].id, firstId);
  assert.deepEqual(reordered[2].outputs, output.outputs);
  await f.request("notebookEdit", {
    ...identity,
    cells: [{ id: inserted, text: "# Reordered" }],
  });
  assert.equal(await f.request("notebookSave", identity), true);
  assert.deepEqual(
    JSON.parse(await readFile(left, "utf8")).map(({ source }) => source),
    ["from extension", "# Reordered", "unsaved draft"],
  );
  assert.deepEqual(await command("tabs.replace", [0, "replacement", false]), {
    applied: true,
    index: -1,
    closed: true,
  });
  assert.deepEqual(await command("tabs.replace", [0, null, false]), {
    applied: true,
    index: -1,
    closed: true,
  });
  assert.equal((await history("undo")).canRedo, true);
  assert.equal(cellsInWorkbench()[0].text, "replacement");
  assert.deepEqual(await command("tabs.restored"), {
    sameCell: true,
    sameDocument: true,
    closed: false,
  });
  assert.equal((await history("redo")).canRedo, false);
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    [inserted, firstId],
  );
  await history("undo");
  assert.equal(
    await command("tabs.replace", [0, "new branch", false]).then(
      ({ applied }) => applied,
    ),
    true,
  );
  assert.equal((await history("redo")).focusId, null);
  assert.equal(cellsInWorkbench()[0].text, "new branch");
  assert.equal(await f.request("notebookSave", identity), true);
  const savedOrder = cellsInWorkbench().map(({ id }) => id);
  assert.equal(await command("tabs.insertPair"), true);
  const expandedOrder = cellsInWorkbench().map(({ id }) => id);
  assert.equal(expandedOrder.length, savedOrder.length + 2);
  assert.equal((await history("undo")).dirty, false);
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    savedOrder,
  );
  assert.equal((await history("redo")).dirty, true);
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    expandedOrder,
  );
  await history("undo");

  const textUri = "memory:/mixed.txt";
  await report({
    documents: [{ uri: textUri, text: "original" }],
    notebookTabs: [tab],
    activeTabKey: tab.key,
  });
  assert.equal(await command("tabs.mixed", [true]), false);
  assert.ok(
    !f.events.some(
      ({ event, payload }) =>
        event === "workbenchRequest" && payload.method === "applyEdit",
    ),
  );
  const rejected = command("tabs.mixed");
  const rejection = await next("applyEdit");
  assert.equal(rejection.params.documents[0].textBefore, "original");
  assert.equal(rejection.params.notebookEdits[0].id, firstId);
  assert.equal(rejection.params.notebookEdits[0].text, "cell: unsaved draft");
  await reply(rejection, false);
  assert.equal(await rejected, false);
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    savedOrder,
  );
  assert.equal(await command("tabs.read", [textUri]), "original");
  const mixed = command("tabs.mixed");
  const mixedRequest = await next("applyEdit", rejection.id);
  const typedDuringApply = f.request("notebookEdit", {
    ...identity,
    cells: [{ id: inserted, text: "queued draft" }],
  });
  assert.ok((await command("tabs.cellSources")).includes("# Reordered"));
  await reply(mixedRequest, true);
  assert.equal(await mixed, true);
  assert.equal(await typedDuringApply, true);
  assert.ok((await command("tabs.cellSources")).includes("queued draft"));
  assert.equal(await command("tabs.read", [textUri]), "file: original");
  assert.equal(cellsInWorkbench()[0].text, "mixed insertion");
  assert.equal(
    cellsInWorkbench().find(({ id }) => id === firstId).text,
    "cell: unsaved draft",
  );
  await history("undo");

  const obsolete = path.join(f.root, "obsolete.txt");
  await writeFile(obsolete, "remove me");
  const withFiles = command("tabs.withFiles");
  const fileRequest = await waitForHostEvent(
    f,
    ({ event, payload }) =>
      event === "workbenchRequest" &&
      payload.method === "applyEdit" &&
      payload.params.files?.length === 3,
  );
  assert.deepEqual(
    fileRequest.params.files.map(({ kind }) => kind),
    ["create", "rename", "delete"],
  );
  assert.equal(
    await f.request("fileOperations", { files: fileRequest.params.files }),
    true,
  );
  await reply(fileRequest, true);
  assert.equal(await withFiles, true);
  assert.equal(
    await readFile(path.join(f.root, "notebook-companion.txt"), "utf8"),
    "",
  );
  await assert.rejects(readFile(obsolete), { code: "ENOENT" });
  assert.equal(cellsInWorkbench()[0].text, "companion");
  await history("undo");
  const beforeFailure = cellsInWorkbench().map(({ id }) => id);
  const failed = command("tabs.withFiles", ["fail"]);
  const failedRequest = await waitForHostEvent(
    f,
    ({ event, payload }) =>
      event === "workbenchRequest" &&
      payload.method === "applyEdit" &&
      payload.id !== fileRequest.id &&
      payload.params.files?.length === 3,
  );
  await assert.rejects(
    f.request("fileOperations", { files: failedRequest.params.files }),
  );
  await reply(failedRequest, false);
  assert.equal(await failed, false);
  assert.equal(
    await readFile(path.join(f.root, "before-failure.txt"), "utf8"),
    "",
  );
  await assert.rejects(readFile(path.join(f.root, "after-failure.txt")), {
    code: "ENOENT",
  });
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    beforeFailure,
  );

  await f.request("notebookSave", identity);
  await report({ notebookTabs: [tab], activeTabKey: tab.key });
  await command("tabs.inspect");
  const unifiedFile = path.join(f.root, "unified.txt");
  const unifiedUri = pathToFileURL(unifiedFile).href;
  const beforeUnified = cellsInWorkbench().map(({ id }) => id);
  const unified = command("tabs.unified");
  const unifiedTextRequest = (replay, textBefore) =>
    waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" &&
        payload.method === "applyEdit" &&
        !!payload.params.historyReplay === replay &&
        payload.params.documents.some(
          (change) =>
            change.uri === unifiedUri && change.textBefore === textBefore,
        ),
    );
  const applyingUnified = await unifiedTextRequest(false, "");
  assert.equal(await readFile(unifiedFile, "utf8"), "");
  await reply(applyingUnified, true);
  assert.equal(await unified, true);
  assert.equal(cellsInWorkbench()[0].text, "workspace cell");
  assert.equal(await command("tabs.read", [unifiedUri]), "workspace text");
  await writeFile(unifiedFile, "external change");
  assert.equal(
    await f.request("workspaceEditHistory", { direction: "undo" }),
    false,
  );
  assert.equal(cellsInWorkbench()[0].text, "workspace cell");
  assert.equal(await command("tabs.read", [unifiedUri]), "workspace text");
  await writeFile(unifiedFile, "");
  const undoUnified = f.request("workspaceEditHistory", {
    direction: "undo",
    uri: notebook.uri,
  });
  const undoText = await Promise.race([
    unifiedTextRequest(true, "workspace text"),
    undoUnified,
  ]);
  assert.equal(
    typeof undoText,
    "object",
    JSON.stringify(f.events.filter(({ event }) => event === "output").at(-1)),
  );
  await reply(undoText, true);
  const undoFile = await waitForHostEvent(
    f,
    ({ event, payload }) =>
      event === "workbenchRequest" &&
      payload.method === "workspaceResourceOperation" &&
      payload.params.historyReplay &&
      payload.params.changes.some(({ from }) => from === unifiedUri),
  );
  const removed = await f.request("fileOperations", {
    files: [undoFile.params.operation],
    reportApplied: true,
    relocate: true,
    expectedChanges: undoFile.params.changes,
  });
  await reply(undoFile, removed);
  assert.equal(await undoUnified, true);
  assert.deepEqual(
    cellsInWorkbench().map(({ id }) => id),
    beforeUnified,
  );
  await assert.rejects(readFile(unifiedFile), { code: "ENOENT" });
  const redoUnified = f.request("workspaceEditHistory", {
    direction: "redo",
    uri: notebook.uri,
  });
  await reply(await unifiedTextRequest(true, ""), true);
  assert.equal(await redoUnified, true);
  assert.equal(await command("tabs.read", [unifiedUri]), "workspace text");
  assert.equal(cellsInWorkbench()[0].text, "workspace cell");
  await f.request("notebookSave", identity);
  const diff = command("tabs.diff", [left, right]);
  const diffRequest = await next("diff");
  assert.equal(diffRequest.params.notebookType, "fixture-cells");
  assert.match(diffRequest.params.modified.text, /after\.cells/);
  const diffTab = {
    key: "diff",
    label: diffRequest.params.title,
    order: -1,
    original: diffRequest.params.original.uri,
    modified: diffRequest.params.modified.uri,
    notebookType: diffRequest.params.notebookType,
  };
  await report({
    notebookTabs: [{ ...tab, visible: false }],
    diffTab,
    activeTabKey: diffTab.key,
  });
  await reply(diffRequest, null);
  await diff;
  assert.deepEqual(await command("tabs.inspect"), {
    label: "Changes",
    input: "TabInputNotebookDiff",
    notebookType: "fixture-cells",
    original: diffTab.original,
    modified: diffTab.modified,
    sameHandle: false,
    events: [[1, 0, 1]],
  });
  const close = command("tabs.close");
  const closeRequest = await next("closeTabs");
  assert.deepEqual(closeRequest.params.tabs, ["diff"]);
  await report({ notebookTabs: [tab], activeTabKey: tab.key });
  await reply(closeRequest, true);
  assert.equal(await close, true);
  assert.deepEqual(await command("tabs.resources"), [tab.uri]);

  const plain = command("tabs.diff", [plainLeft, plainRight]);
  const plainRequest = await next("diff", diffRequest.id);
  assert.equal(plainRequest.params.notebookType, undefined);
  const { original, modified } = plainRequest.params;
  await report({
    diffTab: {
      key: "text-diff",
      label: "Changes",
      order: -1,
      original: original.uri,
      modified: modified.uri,
    },
    activeTabKey: "text-diff",
  });
  await reply(plainRequest, null);
  await plain;
  assert.deepEqual(await command("tabs.inspect"), {
    label: "Changes",
    input: "TabInputTextDiff",
    original: original.uri,
    modified: modified.uri,
    sameHandle: false,
    events: [
      [0, 1, 1],
      [1, 1, 0],
    ],
  });
  assert.deepEqual(await command("tabs.resources"), []);
  const key = 'devyy:comparison:["git","src/hello world.ts"]';
  const reading = command("tabs.read", [
    `devyy-diff:/${encodeURIComponent(key)}?side=original`,
  ]);
  const read = await next("readComparison");
  assert.deepEqual(read.params, { key, side: "side=original" });
  await reply(read, { text: "original snapshot", path: "src/hello world.ts" });
  assert.equal(await reading, "original snapshot");
  await writeFile(path.join(f.root, "ordered-source.txt"), "seed");
  await writeFile(
    path.join(f.root, "ordered-original.cells"),
    "serialized cell",
  );
  const ordered = command("tabs.orderedFiles");
  for (const [file, text] of [
    ["ordered-created.txt", ""],
    ["ordered-destination.txt", "seed"],
  ]) {
    const request = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" &&
        payload.method === "applyEdit" &&
        payload.params.documents.some(({ uri }) => uri.endsWith("/" + file)),
    );
    assert.equal(await readFile(path.join(f.root, file), "utf8"), text);
    await f.request("readDocument", { uri: request.params.documents[0].uri });
    await reply(request, true);
  }
  assert.equal(await ordered, true);
  assert.deepEqual(
    cellsInWorkbench().map(({ text }) => text),
    ["edited after rename", "serialized cell"],
  );
  assert.equal(
    await command("tabs.read", [
      pathToFileURL(path.join(f.root, "ordered-created.txt")).href,
    ]),
    "created text again",
  );
  assert.equal(
    await command("tabs.read", [
      pathToFileURL(path.join(f.root, "ordered-destination.txt")).href,
    ]),
    "seed edited",
  );
  const relocate = async (from, to, openTab) => {
    const operation = command("tabs.relocateLive", [from, to]);
    const workbench = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" &&
        payload.method === "workspaceResourceOperation" &&
        payload.params.changes.some((change) => change.from === from),
    );
    assert.deepEqual(workbench.params.changes, [to ? { from, to } : { from }]);
    const applied = await f.request("fileOperations", {
      files: [workbench.params.operation],
      reportApplied: true,
      relocate: true,
      historyId: workbench.params.historyId,
      openTabs: openTab
        ? [{ uri: from, path: from, active: true, index: 0, ...openTab }]
        : [],
    });
    await reply(workbench, applied);
    if (to?.endsWith(".txt")) {
      const afterRename = await waitForHostEvent(
        f,
        ({ event, payload }) =>
          event === "workbenchRequest" &&
          payload.method === "applyEdit" &&
          payload.params.documents.some(({ uri }) => uri === to),
      );
      assert.equal(
        afterRename.params.documents[0].textBefore,
        "created text again",
      );
      await reply(afterRename, true);
    }
    assert.equal(await operation, true);
  };
  const restore = async (uri) => {
    const undo = f.request("workspaceEditHistory", { direction: "undo", uri });
    const request = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" &&
        payload.method === "workspaceRestoreDocument" &&
        payload.params.uri === uri,
    );
    const restored = await f.request("fileOperations", {
      files: [request.params.operation],
      reportApplied: true,
      restoration: request.params.restoration,
    });
    await reply(request, restored.length === 1);
    assert.equal(await undo, true);
  };
  const redoDeletion = async (uri) => {
    const redo = f.request("workspaceEditHistory", { direction: "redo", uri });
    const request = await waitForHostEvent(
      f,
      ({ event, payload }) =>
        event === "workbenchRequest" &&
        payload.method === "workspaceResourceOperation" &&
        payload.params.historyReplay &&
        payload.params.changes.some(({ from }) => from === uri),
    );
    const applied = await f.request("fileOperations", {
      files: [request.params.operation],
      reportApplied: true,
      relocate: true,
      expectedChanges: request.params.changes,
    });
    await reply(request, applied);
    assert.equal(await redo, true);
  };
  const createdUri = pathToFileURL(
    path.join(f.root, "ordered-created.txt"),
  ).href;
  const liveTextUri = pathToFileURL(path.join(f.root, "live-text.txt")).href;
  await relocate(createdUri, liveTextUri);
  assert.equal(
    await command("tabs.read", [liveTextUri]),
    "renamed: created text again",
  );
  await relocate(liveTextUri, undefined, {
    text: "renamed: created text again; unsent draft",
    dirty: true,
  });
  await assert.rejects(readFile(path.join(f.root, "live-text.txt")), {
    code: "ENOENT",
  });
  const deletedTextPath = path.join(f.root, "live-text.txt");
  await writeFile(deletedTextPath, "external replacement");
  assert.equal(
    await f.request("workspaceEditHistory", {
      direction: "undo",
      uri: liveTextUri,
    }),
    false,
  );
  assert.equal(await readFile(deletedTextPath, "utf8"), "external replacement");
  await rm(deletedTextPath);
  await restore(liveTextUri);
  assert.equal(await readFile(deletedTextPath, "utf8"), "");
  assert.equal(
    await command("tabs.read", [liveTextUri]),
    "renamed: created text again; unsent draft",
  );
  await redoDeletion(liveTextUri);
  await assert.rejects(readFile(deletedTextPath), { code: "ENOENT" });
  const orderedNotebook = pathToFileURL(
    path.join(f.root, "ordered.cells"),
  ).href;
  const liveNotebook = pathToFileURL(path.join(f.root, "live.cells")).href;
  await relocate(orderedNotebook, liveNotebook);
  assert.deepEqual(await command("tabs.resources"), [liveNotebook]);
  assert.equal(cellsInWorkbench()[0].text, "edited live notebook");
  const liveSession = f.events.findLast(
    ({ event }) => event === "notebookStructure",
  ).payload.session;
  assert.equal(
    await f.request("notebookSave", {
      uri: liveNotebook,
      session: liveSession,
    }),
    true,
  );
  assert.equal(
    JSON.parse(await readFile(path.join(f.root, "live.cells"), "utf8"))[0]
      .source,
    "edited live notebook",
  );
  const notebookDisk = await readFile(path.join(f.root, "live.cells"), "utf8");
  const notebookCell = cellsInWorkbench()[0].id;
  await f.request("notebookEdit", {
    uri: liveNotebook,
    session: liveSession,
    cells: [{ id: notebookCell, text: "unsaved live notebook" }],
  });
  await relocate(liveNotebook, undefined, { dirty: true });
  assert.deepEqual(await command("tabs.resources"), []);
  await restore(liveNotebook);
  assert.deepEqual(await command("tabs.resources"), [liveNotebook]);
  assert.equal(
    await readFile(path.join(f.root, "live.cells"), "utf8"),
    notebookDisk,
  );
  assert.equal(
    await f.request("notebookSave", {
      uri: liveNotebook,
      session: liveSession,
    }),
    true,
  );
  assert.equal(
    JSON.parse(await readFile(path.join(f.root, "live.cells"), "utf8"))[0]
      .source,
    "unsaved live notebook",
  );
  await assert.rejects(readFile(path.join(f.root, "ordered-source.txt")), {
    code: "ENOENT",
  });
  await assert.rejects(
    f.request("notebookEdit", {
      ...identity,
      cells: [{ id: firstId, text: "stale" }],
    }),
    /no longer open/,
  );
});

test("language features resolve lazy lenses and retain each semantic provider's legend", async (t) => {
  const f = await fixture(t);
  const ext = await f.extension(
    "language-rendering",
    { activationEvents: ["onStartupFinished"] },
    `
    const v = require('vscode');
    exports.activate = () => {
      v.languages.registerCodeLensProvider('rust', {
        provideCodeLenses: () => [new v.CodeLens(new v.Range(0,0,0,1))],
        resolveCodeLens: lens => { lens.command = { title: 'Run resolved', command: 'fixture.run' }; return lens; }
      });
      v.languages.registerDocumentSemanticTokensProvider('rust', {
        provideDocumentSemanticTokens: () => ({ data: new Uint32Array([0,0,1,0,0]) })
      }, { tokenTypes: ['function'], tokenModifiers: ['readonly'] });
    };
  `,
  );
  await f.request("initialize", {
    extensions: [ext],
    storageRoot: path.join(f.root, "state"),
  });
  const uri = pathToFileURL(path.join(f.root, "main.rs")).href;
  await f.request("editorState", {
    documents: [
      { uri, text: "fn main() {}", languageId: "rust", visible: true },
    ],
    activeUri: uri,
  });
  const unresolved = await f.request("languageFeature", {
    method: "provideCodeLenses",
    uri,
  });
  assert.equal(unresolved[0][0].command, undefined);
  const lenses = await f.request("languageFeature", {
    method: "provideCodeLenses",
    uri,
    context: { resolve: true },
  });
  assert.equal(lenses[0][0].command.title, "Run resolved");
  const tokens = await f.request("languageFeature", {
    method: "provideDocumentSemanticTokens",
    uri,
  });
  assert.deepEqual(tokens[0].data, [0, 0, 1, 0, 0]);
  assert.deepEqual(tokens[0].legend, {
    tokenTypes: ["function"],
    tokenModifiers: ["readonly"],
  });
});

test(
  "language-server trees reload when indexing settles and keep valid child handles",
  { timeout: 15000 },
  async (t) => {
    let ready = false;
    const f = await fixture(t, (request) => {
      assert.equal(request.params.method, "rust-analyzer/fetchDependencyList");
      return {
        crates: ready
          ? [{ name: "serde", version: "1.0", path: "file:///registry/serde" }]
          : [],
      };
    });
    const ext = await f.extension(
      "dependency-tree",
      {
        activationEvents: ["onStartupFinished"],
        contributes: {
          views: {
            explorer: [{ id: "rustDependencies", name: "Rust Dependencies" }],
          },
        },
      },
      `
    const v = require('vscode');
    const { LanguageClient } = require('vscode-languageclient/node');
    exports.activate = async () => {
      const client = new LanguageClient('rust-analyzer', 'Rust', { command: 'fixture-lsp' }, { documentSelector: ['rust'] });
      await client.start();
      v.window.createTreeView('rustDependencies', { treeDataProvider: {
        getChildren: async parent => parent ? [{ name: 'lib.rs' }] : (await client.sendRequest('rust-analyzer/fetchDependencyList', {})).crates,
        getTreeItem: element => ({ label: element.name, description: element.version, collapsibleState: element.version ? 1 : 0 }),
      }});
    };
  `,
    );
    await f.request("initialize", {
      workspaceRoot: f.root,
      storageRoot: f.root,
      extensions: [ext],
    });
    assert.deepEqual(await f.request("tree", { id: "rustDependencies" }), []);
    const before = f.events.length;
    ready = true;
    await f.request("languageServerMessage", {
      language: "rust",
      method: "experimental/serverStatus",
      params: { health: "ok", quiescent: true },
    });
    await waitForHostEvent(
      f,
      (e) => e.event === "treeChanged" && e.payload.id === "rustDependencies",
      before,
    );
    const roots = await f.request("tree", { id: "rustDependencies" });
    assert.equal(roots[0].label, "serde");
    assert.equal(roots[0].description, "1.0");
    const children = await f.request("tree", {
      id: "rustDependencies",
      parent: roots[0].key,
    });
    assert.equal(children[0].label, "lib.rs");
    const refreshed = await f.request("tree", { id: "rustDependencies" });
    assert.notEqual(refreshed[0].key, roots[0].key);
  },
);

test(
  "workbench sprites emit bounded assets, updates, and cleanup",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const ext = await f.extension(
      "sprite",
      { activationEvents: ["onStartupFinished"] },
      `
    const { ui } = require("devyy");
    exports.activate = () => {
      const sprite = ui.createSprite({image: "sprite.gif", x: 25, y: 40});
      sprite.update({ x: 72, opacity: 0.5, animation: {frames: 6, fps: 10, aspectRatio: 1} });
      sprite.hide();
      sprite.show();
      let blocked = false;
      try { ui.createSprite({image: "../outside.gif"}); } catch { blocked = true; }
      if (!blocked) throw Error("Sprites accepted a path outside the extension");
      sprite.dispose();
    };
  `,
    );
    const gif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      "base64",
    );
    await writeFile(path.join(ext.installPath, "sprite.gif"), gif);
    await writeFile(path.join(f.root, "outside.gif"), gif);
    const status = await f.request("initialize", {
      extensions: [ext],
      storageRoot: f.root,
    });
    assert.equal(status[0].status, "active");
    const updates = f.events
      .filter(({ event }) => event === "workbenchSprite")
      .map(({ payload }) => payload);
    assert.equal(updates.length, 5);
    assert.equal(updates[0].sprite.x, 25);
    assert.match(updates[0].sprite.image, /^data:image\/gif;base64,/);
    assert.equal(updates[1].sprite.x, 72);
    assert.deepEqual(updates[1].sprite.animation, {
      frames: 6,
      fps: 10,
      aspectRatio: 1,
    });
    assert.equal(updates[2].sprite, undefined);
    assert.equal(updates[3].sprite.x, 72);
    assert.equal(updates[4].sprite, undefined);
  },
);

for (const location of ["welcome", "local", "remote"]) {
  const remote = location === "remote";
  const editing = location !== "welcome";
  test(
    `Discord Presence publishes the ${location} activity from the Devyy host`,
    { skip: process.platform === "win32", timeout: 8000 },
    async (t) => {
      const fixtureHost = await fixture(t, undefined, true);
      const activities = [];
      const sockets = new Set();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        let buffer = Buffer.alloc(0);
        const reply = (value) => {
          const body = Buffer.from(JSON.stringify(value));
          const header = Buffer.alloc(8);
          header.writeUInt32LE(1);
          header.writeUInt32LE(body.length, 4);
          socket.write(Buffer.concat([header, body]));
        };
        socket.on("data", (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          while (buffer.length >= 8) {
            const size = buffer.readUInt32LE(4);
            if (buffer.length < size + 8) return;
            const opcode = buffer.readUInt32LE(0);
            const bytes = buffer.subarray(8, size + 8);
            buffer = buffer.subarray(size + 8);
            if (opcode === 0) reply({ evt: "READY" });
            if (opcode === 1) {
              const { cmd, args, nonce } = JSON.parse(bytes.toString());
              if (cmd !== "SET_ACTIVITY") continue;
              activities.push(args.activity);
              reply({ cmd, nonce, data: args.activity });
            }
          }
        });
      });
      t.after(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(path.join(fixtureHost.root, "discord-ipc-0"), resolve);
      });
      const statuses = await fixtureHost.request("initialize", {
        workspaceRoot: editing ? fixtureHost.root : undefined,
        workspaceName: remote ? "example-project" : undefined,
        remoteName: remote ? "ssh-remote" : undefined,
        storageRoot: path.join(fixtureHost.root, "state"),
        extensions: [
          {
            id: "devyy.discord-presence",
            installPath: path.resolve("extensions/discord-presence"),
          },
        ],
      });
      assert.equal(statuses[0].status, "active", statuses[0].error);
      if (editing) {
        const uri = pathToFileURL(
          path.join(fixtureHost.root, "README.md"),
        ).href;
        await fixtureHost.request("editorState", {
          documents: [
            { uri, languageId: "markdown", version: 1, text: "# Project" },
          ],
          activeUri: uri,
        });
      }
      const expected = editing ? "Editing README.md" : "On the welcome screen";
      for (
        let i = 0;
        i < 80 &&
        !activities.some((activity) => activity?.details === expected);
        i++
      )
        await new Promise((resolve) => setTimeout(resolve, 25));
      const activity = activities.find((value) => value?.details === expected);
      assert.ok(activity, JSON.stringify(activities));
      assert.ok(activity.timestamps.start > 1e12);
      if (editing) {
        assert.equal(
          activity.state,
          remote
            ? "Remote workspace: example-project"
            : `Workspace: ${path.basename(fixtureHost.root)}`,
        );
        assert.match(activity.assets.large_image, /markdown\.png$/);
        assert.match(activity.assets.small_image, /cdn\.discordapp\.com/);
      } else {
        assert.match(activity.assets.large_image, /cdn\.discordapp\.com/);
      }
    },
  );
}
