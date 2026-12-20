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

import { hostRequest } from "./extensionHost";
import { native } from "./native";
import type { EditorState, Transaction } from "@codemirror/state";
export { fileUri } from "./fileUri";
type EditorSnapshot = Record<string, unknown> & {
  documents: { uri: string; text: string }[];
};
type ExtensionDocumentTransaction = {
  changes: { from: number; to: number; text: string }[];
  reason?: 1 | 2;
};
let state: EditorSnapshot | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
let inFlight: Promise<unknown> | undefined;
let nextSaveId = 0;
const pendingSaves = new Map<number, string>();
const documentChanges = new Map<
  string,
  {
    before: EditorState;
    end: EditorState;
    after: string;
    transactions: ExtensionDocumentTransaction[];
  }
>();
export function queueExtensionDocumentChanges(
  uri: string,
  after: string,
  updates: readonly Transaction[],
) {
  if (!running || !updates.length) return;
  const before = updates[0].startState;
  const end = updates[updates.length - 1].state;
  const transactions: ExtensionDocumentTransaction[] = updates
    .filter((update) => update.docChanged)
    .map((update) => {
      const { startState } = update;
      const offset = (position: number) =>
        position +
        (startState.doc.lineAt(position).number - 1) *
          (startState.lineBreak.length - 1);
      const changes: ExtensionDocumentTransaction["changes"] = [];
      update.changes.iterChanges((from, to, _newFrom, _newTo, text) => {
        changes.push({
          from: offset(from),
          to: offset(to),
          text: text.sliceString(0, text.length, update.state.lineBreak),
        });
      });
      return {
        changes,
        reason: update.isUserEvent("undo")
          ? 1
          : update.isUserEvent("redo")
            ? 2
            : undefined,
      };
    });
  const pending = documentChanges.get(uri);
  if (
    pending?.end.doc === before.doc &&
    pending.end.lineBreak === before.lineBreak &&
    pending.transactions.length + transactions.length <= 128
  ) {
    pending.after = after;
    pending.end = end;
    pending.transactions.push(...transactions);
  } else {
    documentChanges.set(uri, { before, end, after, transactions });
  }
}
export function sendExtensionEditorState(value: EditorSnapshot) {
  state = value;
  clearTimeout(timer);
  if (native && running && !inFlight) timer = setTimeout(flushEditorState, 50);
}
export function sendExtensionEditorViewport(
  editors: Record<string, unknown>[],
) {
  if (!native || !running) return;
  void hostRequest("editorViewport", { editors }).catch(() => {
    // A host restart will send a fresh editor snapshot.
  });
}
export async function notifyExtensionDocumentWillSave(document: {
  path: string;
  uri: string;
  text: string;
  languageId: string;
  reason: number;
}) {
  if (!native || !running) return;
  if (documentChanges.size || inFlight) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const synced = await Promise.race([
        (async () => {
          await inFlight?.catch(() => {});
          await flushEditorState();
          return true;
        })(),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 250);
        }),
      ]);
      if (!synced || !running) return;
    } finally {
      clearTimeout(timer);
    }
  }
  const { path, ...params } = document;
  const saveId = ++nextSaveId;
  pendingSaves.set(saveId, path);
  try {
    await hostRequest("documentWillSave", { ...params, saveId });
  } catch {
    // Saving remains available if the host exits or stops responding.
  } finally {
    pendingSaves.delete(saveId);
  }
}
export function isExtensionSavePending(saveId: unknown, path: string | null) {
  return typeof saveId === "number" && pendingSaves.get(saveId) === path;
}
export async function publishExtensionTabsNow() {
  if (inFlight) await inFlight.catch(() => {});
  await flushEditorState();
}
async function flushEditorState() {
  const pending = state;
  if (!running || !pending) return;
  if (inFlight) return;
  clearTimeout(timer);
  const documents = pending.documents.map((document) => {
    const changes = documentChanges.get(document.uri);
    if (changes?.after !== document.text) return document;
    documentChanges.delete(document.uri);
    return {
      ...document,
      incremental: {
        before: changes.before.sliceDoc(),
        transactions: changes.transactions,
      },
    };
  });
  const open = new Set(documents.map(({ uri }) => uri));
  for (const uri of documentChanges.keys())
    if (!open.has(uri)) documentChanges.delete(uri);
  const request = hostRequest("editorState", { ...pending, documents });
  inFlight = request;
  try {
    await request;
  } catch {
    // The next editor change or host restart will send a fresh snapshot.
  } finally {
    if (inFlight === request) {
      inFlight = undefined;
      if (state && state !== pending) sendExtensionEditorState(state);
    }
  }
}
window.addEventListener("devyy-extension-host-ready", () => {
  running = true;
  if (state) sendExtensionEditorState(state);
});
window.addEventListener("devyy-extension-host-reset", () => {
  running = false;
  pendingSaves.clear();
  documentChanges.clear();
  inFlight = undefined;
  clearTimeout(timer);
});
