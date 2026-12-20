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

"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

module.exports = function installRuntime(api, host) {
  const {
    emit,
    own,
    scoped,
    documents,
    documentOpened,
    documentChanged,
    documentClosed,
    webviews,
    providers,
    extensions,
  } = host;
  const { EventEmitter, Disposable, Uri, Position, Range, Selection } = api;
  const quickInput = require("./quick-input.cjs")(api, host);
  const events = new Map();
  function event(name) {
    if (!events.has(name)) events.set(name, new EventEmitter());
    return events.get(name);
  }
  const pending = new Map();
  const progressTasks = new Map();
  let serial = 0,
    activeEditor,
    editors = [],
    theme = { kind: 2 },
    focused = true;
  function request(method, params = {}, token) {
    if (token?.isCancellationRequested) return Promise.resolve(null);
    const id = String(++serial);
    const ext = own();
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, owner: ext.id };
      pending.set(id, entry);
      entry.cancel = token?.onCancellationRequested(() => {
        if (!pending.delete(id)) return;
        entry.cancel?.dispose();
        emit("cancelRequest", { id, extension: ext.id });
        resolve(null);
      });
      emit("workbenchRequest", { id, method, params, extension: ext.id });
    });
  }
  const workspaceUndo = [],
    workspaceRedo = [],
    workspaceJournals = new Map();
  let replayingWorkspaceEdit = false;
  async function applyEdits(params, token, journal) {
    if (journal)
      for (const { uri } of params.documents)
        if (!documents.has(uri)) await openDocument(Uri.parse(uri));
    const before = new Map(
      params.documents.map((change) => [
        change.uri,
        documents.get(change.uri)?.getText(),
      ]),
    );
    const applied = await request(
      "applyEdit",
      {
        ...params,
        ...(journal
          ? {
              documents: params.documents.map((change) => ({
                ...change,
                textBefore: change.textBefore ?? before.get(change.uri),
              })),
            }
          : {}),
        ...(journal ? { historyId: journal.id } : {}),
      },
      token,
    );
    const recorded = [];
    if (applied)
      for (const change of params.documents) {
        const doc = documents.get(change.uri),
          text = before.get(change.uri);
        if (!doc || text === undefined) continue;
        const edits = change.edits
          .filter((edit) => edit.range)
          .map((edit, index) => ({
            from: doc.offsetAt(edit.range.start),
            to: doc.offsetAt(edit.range.end),
            index,
            text:
              edit.newText !== undefined
                ? edit.newText
                : edit.snippet
                  ? typeof edit.snippet === "string"
                    ? edit.snippet
                    : edit.snippet.value
                  : "",
          }));
        let next = text;
        const ordered = [...edits].sort(
          (a, b) => b.from - a.from || b.to - a.to || b.index - a.index,
        );
        for (const edit of ordered)
          next = next.slice(0, edit.from) + edit.text + next.slice(edit.to);
        const eol = change.edits.find((edit) => edit.newEol)?.newEol;
        if (eol) next = next.replace(/\r?\n/g, eol === 2 ? "\r\n" : "\n");
        if (doc.getText() !== text && doc.getText() !== next) {
          if (journal) journal.valid = false;
          continue;
        }
        if (text !== next)
          recorded.push({ uri: change.uri, before: text, after: next });
        if (doc.getText() === next) continue;
        updateDocument({
          uri: change.uri,
          text: next,
          languageId: doc.languageId,
          isDirty: true,
          incremental: { before: text, transactions: [{ changes: edits }] },
        });
      }
    if (journal && recorded.length)
      journal.steps.push({ kind: "text", changes: recorded });
    return applied;
  }
  function register(map, key, value) {
    map.set(key, value);
    return new Disposable(() => {
      if (map.get(key) === value) map.delete(key);
    });
  }
  const diagnosticCollections = new Map(),
    languageProviders = new Map(),
    contentProviders = new Map(),
    fileProviders = new Map(),
    uriHandlers = new Map(),
    customEditors = new Map(),
    serializers = new Map(),
    fileDecorationProviders = new Map(),
    terminalProfileProviders = new Map(),
    terminalLinkProviders = new Set(),
    timelineProviders = new Map(),
    notebookSerializers = new Map(),
    terminals = [];
  const watcherDisposables = new Set();
  const editorModels = new Map();
  const notebookDocuments = new Map();
  const notebookCellsByDocument = new WeakMap();
  const notebookState = new WeakMap();
  const openingNotebooks = new Map();
  const notebookEditors = new Map();
  let reportedNotebookTabs = new Set();
  let reportedNotebookResources = new Set();
  let visibleNotebookEditors = [];
  let activeNotebookEditor;
  let managedUris = new Set();
  const relocatedResources = new Map();
  const workspaceRestorations = new Map();
  const environments = new Map();
  function position(value) {
    return new Position(value.line, value.character);
  }
  function range(value) {
    return new Range(position(value.start), position(value.end));
  }
  function documentKey(uri) {
    return Uri.parse(uri).toString();
  }
  function replayDocumentTransactions(before, after, incremental) {
    if (
      incremental?.before !== before ||
      !Array.isArray(incremental.transactions)
    )
      return [];
    let text = before;
    const steps = [];
    for (const { changes, reason } of incremental.transactions) {
      if (!Array.isArray(changes)) return [];
      const ordered = changes
        .map((change, index) => ({ ...change, index }))
        .sort((a, b) => b.from - a.from || b.to - a.to || b.index - a.index);
      let end = text.length;
      for (const { from, to, text: insert } of ordered) {
        if (
          !Number.isInteger(from) ||
          !Number.isInteger(to) ||
          from < 0 ||
          from > to ||
          to > end ||
          typeof insert !== "string"
        )
          return [];
        text = text.slice(0, from) + insert + text.slice(to);
        end = from;
      }
      if (ordered.length)
        steps.push({
          changes: ordered,
          text,
          reason: reason === 1 || reason === 2 ? reason : undefined,
        });
    }
    return text === after ? steps : [];
  }
  function updateDocument(value, reason = "change", announceOpen = true) {
    const uri = Uri.parse(value.uri),
      key = uri.toString();
    let doc = documents.get(key);
    const opened = !doc;
    if (!doc) {
      let text = "";
      let lines = [""],
        lineStarts = [0];
      doc = {
        uri,
        fileName: uri.fsPath,
        isUntitled: uri.scheme === "untitled",
        isClosed: false,
        isDirty: false,
        version: 0,
        languageId: "plaintext",
        eol: 1,
        get lineCount() {
          return lines.length;
        },
        _set(value) {
          text = value;
          lines = value.split(/\r?\n/);
          lineStarts = [0];
          for (const match of value.matchAll(/\r?\n/g))
            lineStarts.push(match.index + match[0].length);
        },
        getText(r) {
          return r
            ? text.slice(this.offsetAt(r.start), this.offsetAt(r.end))
            : text;
        },
        lineAt(value) {
          const line = typeof value === "number" ? value : value.line;
          if (line < 0 || line >= lines.length)
            throw new RangeError("Invalid line");
          const t = lines[line],
            r = new Range(line, 0, line, t.length);
          return {
            lineNumber: line,
            text: t,
            range: r,
            rangeIncludingLineBreak: new Range(
              r.start,
              line + 1 < lines.length ? new Position(line + 1, 0) : r.end,
            ),
            firstNonWhitespaceCharacterIndex:
              t.search(/\S/) < 0 ? t.length : t.search(/\S/),
            isEmptyOrWhitespace: !t.trim(),
          };
        },
        offsetAt(p) {
          if (p.line < 0) return 0;
          if (p.line >= lines.length) return text.length;
          return (
            lineStarts[p.line] +
            Math.max(0, Math.min(p.character, lines[p.line].length))
          );
        },
        positionAt(offset) {
          const n = Math.max(0, Math.min(offset, text.length));
          let low = 0,
            high = lineStarts.length;
          while (low + 1 < high) {
            const mid = (low + high) >> 1;
            if (lineStarts[mid] <= n) low = mid;
            else high = mid;
          }
          return new Position(
            low,
            Math.min(n - lineStarts[low], lines[low].length),
          );
        },
        validatePosition(p) {
          return this.positionAt(this.offsetAt(p));
        },
        validateRange(r) {
          return new Range(
            this.validatePosition(r.start),
            this.validatePosition(r.end),
          );
        },
        getWordRangeAtPosition(p, regex = /[\p{L}\p{N}_$]+/gu) {
          const text = lines[p.line];
          if (text === undefined) return;
          const re = new RegExp(
            regex.source,
            regex.flags.includes("g") ? regex.flags : regex.flags + "g",
          );
          for (const m of text.matchAll(re)) {
            if (
              m[0].length &&
              m.index <= p.character &&
              m.index + m[0].length >= p.character
            )
              return new Range(p.line, m.index, p.line, m.index + m[0].length);
          }
        },
        save: () => request("saveDocument", { uri: key }),
      };
      documents.set(key, doc);
    }
    const old = doc.getText();
    const oldDirty = doc.isDirty;
    const next = value.text ?? old;
    doc.languageId = value.languageId || doc.languageId;
    doc.isDirty = !!value.isDirty;
    doc.isClosed = false;
    doc.isUntitled = doc.uri.scheme === "untitled";
    if (opened) {
      doc._set(next);
      doc.version++;
      doc.eol = next.includes("\r\n") ? 2 : 1;
      if (announceOpen) documentOpened.fire(doc);
    } else {
      const replay = replayDocumentTransactions(old, next, value.incremental);
      const steps = replay.length
        ? replay
        : old !== next
          ? [{ changes: [{ from: 0, to: old.length, text: next }], text: next }]
          : [];
      for (const step of steps) {
        const contentChanges = step.changes.map(({ from, to, text }) => ({
          range: new Range(doc.positionAt(from), doc.positionAt(to)),
          rangeOffset: from,
          rangeLength: to - from,
          text,
        }));
        doc._set(step.text);
        doc.version++;
        doc.eol = step.text.includes("\r\n") ? 2 : 1;
        documentChanged.fire({
          document: doc,
          contentChanges,
          reason: step.reason,
        });
      }
      if (!steps.length && oldDirty !== doc.isDirty)
        documentChanged.fire({
          document: doc,
          contentChanges: [],
          reason: undefined,
        });
    }
    if (reason === "save") event("workspace.onDidSaveTextDocument").fire(doc);
    return doc;
  }
  async function openDocument(value) {
    if (typeof value === "string") value = Uri.file(value);
    if (!value?.scheme) {
      const uri = Uri.parse("untitled:Untitled-" + ++serial);
      return updateDocument({
        uri: uri.toString(),
        text: value?.content || "",
        languageId: value?.language || "plaintext",
      });
    }
    if (value.scheme === "devyy-diff") {
      const snapshot = await request("readComparison", {
        key: value.path.slice(1),
        side: value.query,
      });
      if (!snapshot) throw api.FileSystemError.FileNotFound(value);
      return updateDocument({
        uri: value.toString(),
        text: snapshot.text,
        languageId: languageFor(snapshot.path ?? ""),
      });
    }
    if (documents.has(value.toString())) return documents.get(value.toString());
    const provider = contentProviders.get(value.scheme);
    const text = provider
      ? await provider.provideTextDocumentContent(
          value,
          new api.CancellationTokenSource().token,
        )
      : value.scheme === "untitled"
        ? ""
        : Buffer.from(await api.workspace.fs.readFile(value)).toString("utf8");
    return updateDocument({
      uri: value.toString(),
      text,
      languageId: languageFor(value.fsPath),
    });
  }
  function languageFor(file) {
    const ext = path.extname(file);
    for (const e of extensions.values())
      for (const l of e.manifest.contributes?.languages || [])
        if (
          l.extensions?.includes(ext) ||
          l.filenames?.includes(path.basename(file))
        )
          return l.id;
    return (
      {
        ".ts": "typescript",
        ".tsx": "typescriptreact",
        ".js": "javascript",
        ".jsx": "javascriptreact",
        ".rs": "rust",
        ".py": "python",
        ".json": "json",
        ".md": "markdown",
        ".css": "css",
        ".html": "html",
      }[ext] || "plaintext"
    );
  }
  function makeEditor(doc, value = {}) {
    const key = doc.uri.toString();
    const previous = editorModels.get(key);
    const selections = (
      value.selections ||
      previous?._selections || [
        {
          anchor: { line: 0, character: 0 },
          active: { line: 0, character: 0 },
        },
      ]
    ).map(
      (s) =>
        new Selection(
          position(s.anchor || s.start),
          position(s.active || s.end),
        ),
    );
    if (previous?.document === doc) {
      previous._selections = selections;
      previous.viewColumn = value.viewColumn ?? previous.viewColumn;
      if (value.visibleRanges)
        previous.visibleRanges = value.visibleRanges.map(range);
      if (value.options) previous.options = value.options;
      return previous;
    }
    const editor = {
      document: doc,
      _selections: selections,
      get selection() {
        return this._selections[0];
      },
      set selection(value) {
        this.selections = [value];
      },
      get selections() {
        return this._selections;
      },
      set selections(values) {
        if (!Array.isArray(values) || !values.length)
          throw new Error("An editor must have at least one selection");
        this._selections = values.map(
          (value) =>
            new Selection(
              position(value.anchor ?? value.start),
              position(value.active ?? value.end),
            ),
        );
        void request("setSelections", {
          uri: key,
          selections: this._selections.map(({ anchor, active }) => ({
            anchor,
            active,
          })),
        }).catch((error) =>
          emit("output", { text: `Editor selection: ${error.message}` }),
        );
      },
      visibleRanges: value.visibleRanges?.map(range) || [
        new Range(
          0,
          0,
          Math.max(0, doc.lineCount - 1),
          doc.lineAt(doc.lineCount - 1).text.length,
        ),
      ],
      options: value.options || {},
      viewColumn: value.viewColumn ?? 1,
      edit: async (callback, options) => {
        const edits = [];
        callback({
          replace: (r, t) => edits.push(api.TextEdit.replace(r, t)),
          insert: (p, t) => edits.push(api.TextEdit.insert(p, t)),
          delete: (r) => edits.push(api.TextEdit.delete(r)),
          setEndOfLine: (eol) => edits.push(api.TextEdit.setEndOfLine(eol)),
        });
        return applyEdits({
          documents: [
            {
              uri: doc.uri.toString(),
              version: doc.version,
              textBefore: doc.getText(),
              edits,
            },
          ],
          options,
        });
      },
      insertSnippet: async (snippet, location, options) => {
        const raw =
          typeof snippet === "string" ? snippet : (snippet?.value ?? "");
        const locations =
          location === undefined
            ? editor.selections
            : Array.isArray(location)
              ? location
              : [location];
        const ranges = locations.map((loc) => {
          const { start, end } =
            loc instanceof Position ? new Range(loc, loc) : loc;
          return { start, end };
        });
        const textBefore = doc.getText();
        const result = await request("insertSnippet", {
          uri: key,
          fileName: doc.fileName,
          template: raw,
          ranges,
          textBefore,
          options,
        });
        if (!result) return false;
        if (!doc.isClosed && doc.getText() === textBefore)
          updateDocument({
            uri: key,
            text: result.text,
            languageId: doc.languageId,
            isDirty: true,
          });
        if (!doc.isClosed && doc.getText() === result.text)
          makeEditor(doc, { selections: result.selections });
        return true;
      },
      revealRange: (r, revealType = 0) => {
        void request("revealRange", {
          uri: doc.uri.toString(),
          range: r,
          revealType,
        }).catch((error) =>
          emit("output", {
            text: `Editor reveal: ${error.message}`,
            level: "warn",
          }),
        );
      },
      setDecorations: (type, rangesOrOptions) => {
        const list = Array.isArray(rangesOrOptions) ? rangesOrOptions : [];
        const ranges = list.map((item) => {
          if (item && item.range) {
            return {
              range: item.range,
              hoverMessage: item.hoverMessage,
              renderOptions: item.renderOptions,
            };
          }
          return item;
        });
        emit("decorations", {
          key: type?.key || String(type),
          uri: doc.uri.toString(),
          ranges,
        });
      },
      show: () => request("showDocument", { uri: doc.uri.toString() }),
      hide: () => request("closeDocument", { uri: doc.uri.toString() }),
    };
    editorModels.set(key, editor);
    return editor;
  }
  function matches(selector, doc) {
    if (!selector) return 0;
    if (Array.isArray(selector))
      return Math.max(0, ...selector.map((s) => matches(s, doc)));
    if (typeof selector === "string")
      return selector === "*" ? 5 : selector === doc.languageId ? 10 : 0;
    if (
      selector.language &&
      selector.language !== "*" &&
      selector.language !== doc.languageId
    )
      return 0;
    if (
      selector.scheme &&
      selector.scheme !== "*" &&
      selector.scheme !== doc.uri.scheme
    )
      return 0;
    if (
      selector.notebookType &&
      selector.notebookType !== "*" &&
      selector.notebookType !== doc.notebookType
    )
      return 0;
    if (selector.pattern && !globMatch(selector.pattern, doc.uri.fsPath))
      return 0;
    return 10;
  }
  function globExpression(pattern) {
    let s = "";
    let braces = 0;
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i];
      if (c === "*" && pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          s += "(?:.*/)?";
        } else s += ".*";
      } else if (c === "*") s += "[^/]*";
      else if (c === "?") s += "[^/]";
      else if (c === "{") {
        s += "(?:";
        braces++;
      } else if (c === "}" && braces) {
        s += ")";
        braces--;
      } else if (c === "," && braces) s += "|";
      else if (c === "[" && pattern.indexOf("]", i + 1) > i + 1) {
        const end = pattern.indexOf("]", i + 1);
        const chars = pattern.slice(i + 1, end);
        s += chars.startsWith("!")
          ? "[^/" + chars.slice(1).replace(/\\/g, "\\\\") + "]"
          : "[" + chars.replace(/^\^/, "\\^").replace(/\\/g, "\\\\") + "]";
        i = end;
      } else s += c.replace(/[.()[\]\\+^$|]/g, "\\$&");
    }
    return new RegExp("^" + s + "$");
  }
  function globMatch(pattern, file) {
    const base =
      typeof pattern === "string"
        ? host.root()
        : pattern.baseUri?.fsPath || pattern.base || host.root();
    const glob = typeof pattern === "string" ? pattern : pattern.pattern;
    return globExpression(glob).test(
      (base ? path.relative(base, file) : file).split(path.sep).join("/"),
    );
  }
  function notebookTypeFor(uri) {
    const file = uri.path.replace(/\\/g, "/");
    for (const extension of extensions.values())
      for (const notebook of extension.manifest.contributes?.notebooks ?? [])
        if (
          notebook.selector?.some(
            ({ filenamePattern, excludeFileNamePattern }) => {
              const matches = (pattern) =>
                globExpression(pattern).test(
                  pattern.includes("/")
                    ? file.replace(/^\//, "")
                    : path.posix.basename(file),
                );
              return (
                filenamePattern &&
                matches(filenamePattern) &&
                (!excludeFileNamePattern || !matches(excludeFileNamePattern))
              );
            },
          )
        )
          return notebook.type;
    return undefined;
  }
  async function openNotebook(uriOrType, data) {
    const untitled = typeof uriOrType === "string" && !uriOrType.includes(":");
    const uri = untitled
      ? Uri.parse("untitled:Notebook-" + ++serial)
      : typeof uriOrType === "string"
        ? Uri.parse(uriOrType)
        : uriOrType;
    const key = uri.toString();
    const existing = notebookDocuments.get(key);
    if (existing) return existing;
    if (openingNotebooks.has(key)) return openingNotebooks.get(key);
    const notebookType =
      (untitled ? uriOrType : notebookTypeFor(uri)) ??
      (uri.path.endsWith(".ipynb") ? "jupyter-notebook" : undefined);
    if (!notebookType) throw new Error(`No notebook type for ${uri}`);
    const opening = (async () => {
      let diskBytes;
      if (!data && uri.scheme !== "untitled") {
        await host.activateEvent("onNotebookSerializer:" + notebookType);
        if (!notebookSerializers.has(notebookType))
          await host.activateEvent("onNotebook:" + notebookType);
        const entry = notebookSerializers.get(notebookType);
        if (!entry)
          throw new Error(`No serializer for notebook type ${notebookType}`);
        const bytes = await api.workspace.fs.readFile(uri);
        diskBytes = Buffer.from(bytes);
        data = await host.scope.run(entry.ext, () =>
          entry.serializer.deserializeNotebook(
            bytes,
            new api.CancellationTokenSource().token,
          ),
        );
      }
      const cells = [];
      const notebook = {
        uri,
        notebookType,
        version: 1,
        isDirty: false,
        isUntitled: uri.scheme === "untitled",
        isClosed: false,
        metadata: data?.metadata ?? {},
        get cellCount() {
          return cells.length;
        },
        cellAt: (index) => cells[index],
        getCells: (range) =>
          range ? cells.slice(range.start, range.end) : [...cells],
        save: () => saveNotebook(notebook),
      };
      const state = {
        session: ++serial,
        diskBytes,
        cells,
        undo: [],
        redo: [],
        revisions: new WeakMap(),
        saved: [],
      };
      notebookState.set(notebook, state);
      for (const cell of data?.cells ?? [])
        cells.push(makeNotebookCell(notebook, cell));
      state.saved = snapshotNotebookCells(state);
      notebookDocuments.set(key, notebook);
      for (const { document } of cells) documentOpened.fire(document);
      event("workspace.onDidOpenNotebookDocument").fire(notebook);
      return notebook;
    })();
    openingNotebooks.set(key, opening);
    try {
      return await opening;
    } finally {
      openingNotebooks.delete(key);
    }
  }
  function makeNotebookCell(notebook, data) {
    const document = updateDocument(
      {
        uri: notebook.uri
          .with({
            scheme: "vscode-notebook-cell",
            query: notebook.uri.toString(),
            fragment: String(++serial),
          })
          .toString(),
        text: data.value,
        languageId: data.languageId,
      },
      "change",
      false,
    );
    document.save = notebook.save;
    const cell = {
      ...data,
      notebook,
      document,
      get index() {
        return notebookState.get(notebook).cells.indexOf(this);
      },
    };
    notebookCellsByDocument.set(document, cell);
    return cell;
  }
  const notebookCellId = (cell) => cell.document.uri.fragment;
  const findNotebookCell = (notebook, id) =>
    notebookState
      .get(notebook)
      .cells.find((cell) => notebookCellId(cell) === id);
  function closeNotebookCell(cell) {
    const { document } = cell;
    document.isClosed = true;
    const execution = notebookExecutions.get(cell);
    execution?.cancel();
    execution?.execution.end(undefined);
    documents.delete(document.uri.toString());
    documentClosed.fire(document);
  }
  function snapshotNotebookCells(state) {
    return state.cells.map((cell) => [cell, state.revisions.get(cell) ?? 0]);
  }
  function updateNotebookDirty(notebook) {
    const state = notebookState.get(notebook);
    notebook.isDirty =
      state.cells.length !== state.saved.length ||
      state.cells.some((cell, index) => {
        const [savedCell, revision] = state.saved[index];
        return (
          cell !== savedCell || (state.revisions.get(cell) ?? 0) !== revision
        );
      });
  }
  function notebookHistoryState(notebook) {
    const state = notebookState.get(notebook);
    return {
      dirty: notebook.isDirty,
      canUndo: state.undo.length > 0,
      canRedo: state.redo.length > 0,
    };
  }
  function publishNotebookStructure(
    notebook,
    contentChanges,
    opened = [],
    closed = [],
    record = true,
    cellChanges = [],
  ) {
    const state = notebookState.get(notebook);
    if (record) {
      state.undo.push(
        contentChanges.map(({ range, addedCells, removedCells }) => ({
          range: new api.NotebookRange(range.start, range.end),
          addedCells: [...addedCells],
          removedCells: [...removedCells],
        })),
      );
      if (state.undo.length > 100) state.undo.shift();
      state.redo.length = 0;
    }
    notebook.version++;
    updateNotebookDirty(notebook);
    for (const cell of closed) closeNotebookCell(cell);
    for (const { document } of opened) {
      document.isClosed = false;
      documents.set(document.uri.toString(), document);
      documentOpened.fire(document);
    }
    event("workspace.onDidChangeNotebookDocument").fire({
      notebook,
      contentChanges,
      cellChanges,
    });
    emit("notebookStructure", {
      ...notebookIdentity(notebook),
      ...notebookHistoryState(notebook),
      cells: notebook.getCells().map(notebookCellPreview),
    });
  }
  function replayNotebookStructure(notebook, direction) {
    const state = notebookState.get(notebook);
    const undoing = direction === "undo";
    const stack = undoing ? state.undo : state.redo;
    const transaction = stack.pop();
    if (!transaction) return null;
    const changes = undoing
      ? [...transaction]
          .reverse()
          .map(({ range, addedCells, removedCells }) => ({
            range: new api.NotebookRange(
              range.start,
              range.start + addedCells.length,
            ),
            addedCells: removedCells,
            removedCells: addedCells,
          }))
      : transaction;
    const before = new Set(state.cells);
    for (const { range, addedCells, removedCells } of changes)
      state.cells.splice(range.start, removedCells.length, ...addedCells);
    const after = new Set(state.cells);
    (undoing ? state.redo : state.undo).push(transaction);
    publishNotebookStructure(
      notebook,
      changes,
      state.cells.filter((cell) => !before.has(cell)),
      [...before].filter((cell) => !after.has(cell)),
      false,
    );
    const focus =
      changes
        .flatMap(({ addedCells }) => addedCells)
        .find((cell) => after.has(cell)) ??
      state.cells[Math.min(changes[0].range.start, state.cells.length - 1)];
    return focus ? notebookCellId(focus) : null;
  }
  function prepareNotebookStructures(entries) {
    const plans = [];
    for (const [uri, edits] of entries) {
      const notebook = notebookDocuments.get(uri.toString());
      if (
        !notebook ||
        notebook.isClosed ||
        edits.some(
          (edit) =>
            !(edit instanceof api.NotebookEdit) ||
            !(edit.range instanceof api.NotebookRange),
        )
      )
        return null;
      const ordered = edits
        .map((edit, order) => ({ edit, order }))
        .sort(
          (a, b) =>
            b.edit.range.start - a.edit.range.start ||
            b.edit.range.end - a.edit.range.end ||
            b.order - a.order,
        );
      let end = notebook.cellCount;
      for (const {
        edit: { range, newCells },
      } of ordered) {
        if (
          !Number.isInteger(range.start) ||
          !Number.isInteger(range.end) ||
          range.start < 0 ||
          range.end > end ||
          range.end < range.start ||
          !Array.isArray(newCells) ||
          newCells.some(
            (cell) =>
              !cell ||
              ![1, 2].includes(cell.kind) ||
              typeof cell.value !== "string" ||
              typeof cell.languageId !== "string",
          )
        )
          return null;
        end = range.start;
      }
      plans.push({ notebook, ordered });
    }
    return plans;
  }
  function commitNotebookWorkspaceEdit(plans, sources, journal) {
    const transactions = new Map();
    const transactionFor = (notebook) => {
      if (!transactions.has(notebook))
        transactions.set(notebook, {
          contentChanges: [],
          cellChanges: [],
          sources: [],
        });
      return transactions.get(notebook);
    };
    for (const { notebook, ordered } of plans) {
      const { cells } = notebookState.get(notebook);
      for (const {
        edit: { range, newCells },
      } of ordered) {
        if (range.isEmpty && !newCells.length) continue;
        const addedCells = newCells.map((cell) =>
          makeNotebookCell(notebook, cell),
        );
        const removedCells = cells.splice(
          range.start,
          range.end - range.start,
          ...addedCells,
        );
        transactionFor(notebook).contentChanges.push({
          range,
          addedCells,
          removedCells,
        });
      }
    }
    for (const { cell, textBefore, text, changes, revision } of sources) {
      if (text === textBefore) continue;
      const { notebook, document } = cell;
      const { revisions } = notebookState.get(notebook);
      const beforeRevision = revisions.get(cell) ?? 0;
      const afterRevision = revision ?? beforeRevision + 1;
      revisions.set(cell, afterRevision);
      notebook.isDirty = true;
      updateDocument({
        uri: document.uri.toString(),
        text,
        isDirty: true,
        incremental: { before: textBefore, transactions: [{ changes }] },
      });
      transactionFor(notebook).cellChanges.push({ cell, document });
      transactionFor(notebook).sources.push({
        cell,
        before: textBefore,
        after: text,
        beforeRevision,
        afterRevision,
        outputs: cell.outputs,
      });
    }
    for (const [
      notebook,
      { contentChanges, cellChanges, sources: cellSources },
    ] of transactions) {
      publishNotebookStructure(
        notebook,
        contentChanges,
        contentChanges.flatMap(({ addedCells }) => addedCells),
        contentChanges.flatMap(({ removedCells }) => removedCells),
        contentChanges.length > 0,
        cellChanges,
      );
      if (journal) {
        const state = notebookState.get(notebook);
        const structure = contentChanges.length ? state.undo.at(-1) : undefined;
        const cellSnapshots = new Map(
          contentChanges.flatMap(({ addedCells, removedCells }) =>
            [...addedCells, ...removedCells].map((cell) => [
              cell,
              { text: cell.document.getText(), outputs: cell.outputs },
            ]),
          ),
        );
        journal.steps.push({
          kind: "notebook",
          notebook,
          structure,
          priorStructure: state.undo.at(-1),
          sources: cellSources,
          cellSnapshots,
        });
      }
    }
  }
  function prepareNotebookSource(cell, edits) {
    const { document } = cell;
    const textBefore = document.getText();
    const changes = [];
    for (const edit of edits) {
      if (edit.range) {
        const { start, end } = edit.range;
        const valid = [start, end].every((position) => {
          if (
            !Number.isInteger(position?.line) ||
            !Number.isInteger(position?.character)
          )
            return false;
          const checked = document.validatePosition(position);
          return (
            position.line === checked.line &&
            position.character === checked.character
          );
        });
        const text = edit.newText ?? edit.snippet?.value ?? edit.snippet;
        if (!valid || typeof text !== "string") return null;
        changes.push({
          from: document.offsetAt(start),
          to: document.offsetAt(end),
          text,
        });
      } else if (edit.newEol !== 1 && edit.newEol !== 2) {
        return null;
      }
    }
    const ordered = changes
      .map((change, index) => ({ ...change, index }))
      .sort((a, b) => b.from - a.from || b.to - a.to || b.index - a.index);
    let text = textBefore;
    let boundary = text.length;
    for (const { from, to, text: insert } of ordered) {
      if (from > to || to > boundary) return null;
      text = text.slice(0, from) + insert + text.slice(to);
      boundary = from;
    }
    const eol = edits.find((edit) => edit.newEol)?.newEol;
    if (eol) text = text.replace(/\r?\n/g, eol === 2 ? "\r\n" : "\n");
    return { cell, textBefore, text, changes };
  }
  function fileOperationTouches(op, uri) {
    const targets = op.kind === "rename" ? [op.oldUri, op.newUri] : [op.uri];
    return targets.some((target) => {
      const resource = Uri.revive(target);
      if (
        uri.scheme !== resource.scheme ||
        uri.authority !== resource.authority
      )
        return false;
      const paths =
        uri.scheme === "file" && process.platform === "win32"
          ? path.win32
          : path.posix;
      const relative = paths.relative(resource.path, uri.path);
      return (
        relative === "" ||
        (!paths.isAbsolute(relative) &&
          relative !== ".." &&
          !relative.startsWith(".." + paths.sep))
      );
    });
  }
  function liveResourceChanges(operation) {
    const source = Uri.revive(
      operation.kind === "rename" ? operation.oldUri : operation.uri,
    );
    const destination =
      operation.kind === "rename" ? Uri.revive(operation.newUri) : undefined;
    const resources = new Set([
      ...managedUris,
      ...notebookDocuments.keys(),
      ...[...documents].filter(([, doc]) => doc.isDirty).map(([uri]) => uri),
    ]);
    const changes = [];
    for (const from of resources) {
      const uri = Uri.parse(from);
      if (!fileOperationTouches({ kind: "delete", uri: source }, uri)) continue;
      const relative =
        source.scheme === "file" && process.platform === "win32"
          ? path.win32.relative(source.fsPath, uri.fsPath).replace(/\\/g, "/")
          : path.posix.relative(source.path, uri.path);
      const to = destination
        ?.with({
          path: relative
            ? path.posix.join(destination.path, relative)
            : destination.path,
          query: uri.query,
          fragment: uri.fragment,
        })
        .toString();
      changes.push({ from, to });
    }
    return changes;
  }
  function relocateLiveResources(changes) {
    for (const { from, to } of changes) {
      if (from === to) continue;
      for (const [original, target] of relocatedResources)
        if (target === from) relocatedResources.set(original, to);
      relocatedResources.set(from, to);
      const notebook = notebookDocuments.get(from);
      if (notebook) {
        notebookDocuments.delete(from);
        const reported = reportedNotebookResources.delete(from);
        if (to) {
          notebook.uri = Uri.parse(to);
          notebookDocuments.set(to, notebook);
          if (reported) reportedNotebookResources.add(to);
        } else {
          notebook.isClosed = true;
          for (const cell of notebook.getCells()) closeNotebookCell(cell);
          event("workspace.onDidCloseNotebookDocument").fire(notebook);
        }
      }
      const document = documents.get(from);
      editorModels.delete(from);
      if (!document) continue;
      const managed = managedUris.delete(from);
      documents.delete(from);
      document.isClosed = true;
      documentClosed.fire(document);
      if (to) {
        updateDocument({
          uri: to,
          text: document.getText(),
          languageId: document.languageId,
          isDirty: document.isDirty,
        });
        if (managed) managedUris.add(to);
      }
    }
  }
  const isNotebookEdit = ([uri, edits]) =>
    uri.scheme === "vscode-notebook-cell" ||
    edits.some((entry) => entry instanceof api.NotebookEdit);
  async function workspaceFileSnapshot(uri) {
    if (uri.scheme !== "file")
      throw new Error("Workspace history requires local files.");
    try {
      const stat = await fs.promises.lstat(uri.fsPath);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024)
        throw new Error("Resource exceeds workspace history limits.");
      return (await fs.promises.readFile(uri.fsPath)).toString("base64");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  async function captureFileHistory(journal, op, openTabs = []) {
    if (!journal?.valid) return;
    try {
      const from = Uri.revive(op.kind === "rename" ? op.oldUri : op.uri);
      const to = op.kind === "rename" ? Uri.revive(op.newUri) : undefined;
      const before = await workspaceFileSnapshot(from);
      journal.diskBytes = (journal.diskBytes ?? 0) + (before?.length ?? 0);
      if (
        journal.diskBytes > 8 * 1024 * 1024 ||
        (to &&
          (before === null || (await workspaceFileSnapshot(to)) !== null)) ||
        (op.kind === "create" && before !== null) ||
        (op.kind === "delete" && before === null)
      )
        throw new Error("This file operation cannot be replayed safely.");
      let live;
      if (op.kind === "delete" && liveResourceChanges(op).length) {
        const key = from.toString();
        const document = documents.get(key);
        const notebook = notebookDocuments.get(key);
        const tab = openTabs.find(({ uri }) => uri === key);
        live = {
          document,
          notebook,
          tab,
          text: tab?.text ?? document?.getText(),
          dirty: tab?.dirty ?? document?.isDirty,
          cells: notebook?.getCells().map((cell) => ({
            cell,
            text: cell.document.getText(),
            outputs: cell.outputs,
          })),
        };
        journal.diskBytes +=
          (live.text?.length ?? 0) +
          (live.cells ?? []).reduce(
            (length, { text }) => length + text.length,
            0,
          );
        if (journal.diskBytes > 8 * 1024 * 1024)
          throw new Error(
            "Open document recovery exceeds workspace history limits.",
          );
      }
      const mode =
        op.kind === "delete"
          ? (await fs.promises.stat(from.fsPath)).mode & 0o777
          : undefined;
      return { kind: "file", op, from, to, before, mode, live };
    } catch {
      journal.valid = false;
    }
  }
  function workspaceHistoryUris(entry) {
    return [
      ...new Set(
        (entry?.steps ?? []).flatMap((step) =>
          step.kind === "file"
            ? [step.from.toString(), ...(step.to ? [step.to.toString()] : [])]
            : step.kind === "notebook"
              ? [step.notebook.uri.toString()]
              : step.changes.map(({ uri }) => uri),
        ),
      ),
    ];
  }
  function publishWorkspaceHistory() {
    emit("workspaceHistory", {
      undo: workspaceHistoryUris(workspaceUndo.at(-1)),
      redo: workspaceHistoryUris(workspaceRedo.at(-1)),
    });
  }
  async function runWorkspaceResourceOperation(
    operation,
    historyId,
    historyReplay = false,
    restoredNotebook,
  ) {
    const changes = liveResourceChanges(operation);
    if (changes.length) {
      if (
        operation.kind === "create" ||
        changes.some(
          ({ from, to }) =>
            to &&
            to !== from &&
            (notebookDocuments.has(to) ||
              managedUris.has(to) ||
              documents.get(to)?.isDirty),
        )
      )
        return false;
      return request("workspaceResourceOperation", {
        operation,
        changes,
        historyId,
        historyReplay,
        ...(historyReplay
          ? {
              historyText: changes.map(({ from }) => ({
                uri: from,
                text: documents.get(from)?.getText(),
              })),
              historyNotebook: restoredNotebook,
            }
          : {}),
      });
    }
    if (
      [
        ...notebookDocuments.keys(),
        ...managedUris,
        ...[...documents].filter(([, doc]) => doc.isDirty).map(([uri]) => uri),
      ].some((uri) => fileOperationTouches(operation, Uri.parse(uri)))
    )
      return false;
    return runtime.methods.fileOperations({
      files: [operation],
      reportApplied: true,
      historyId,
    });
  }
  function restoreLiveDocument({ from, live }) {
    const key = from.toString();
    if (live.notebook) {
      live.notebook.isClosed = false;
      notebookDocuments.set(key, live.notebook);
      for (const { document } of live.notebook.getCells()) {
        document.isClosed = false;
        documents.set(document.uri.toString(), document);
        documentOpened.fire(document);
      }
      event("workspace.onDidOpenNotebookDocument").fire(live.notebook);
    }
    if (live.document) {
      live.document.isClosed = false;
      live.document.isDirty = live.dirty;
      if (live.document.getText() !== live.text) {
        live.document._set(live.text);
        live.document.version++;
        live.document.eol = live.text.includes("\r\n") ? 2 : 1;
      }
      documents.set(key, live.document);
      if (live.tab) managedUris.add(key);
      documentOpened.fire(live.document);
    }
  }
  async function restoreDeletedResource(step, operation) {
    const key = step.from.toString();
    if (notebookDocuments.has(key) || documents.has(key)) return false;
    const restoration = String(++serial);
    workspaceRestorations.set(restoration, step);
    try {
      if (!step.live.tab)
        return (
          (
            await runtime.methods.fileOperations({
              files: [operation],
              reportApplied: true,
              restoration,
            })
          ).length === 1
        );
      return await request("workspaceRestoreDocument", {
        restoration,
        uri: key,
        operation,
        tab: step.live.tab,
        notebook: step.live.notebook
          ? notebookPreview(step.live.notebook)
          : undefined,
        diskText: Buffer.from(step.before, "base64").toString("utf8"),
      });
    } finally {
      workspaceRestorations.delete(restoration);
    }
  }
  function workspaceFileTransition({ from, to, before, op }, undoing) {
    const after = op.kind === "create" ? (op.contents ?? "") : null;
    return [
      {
        uri: from,
        expected: undoing ? after : before,
        next: undoing ? before : after,
      },
      ...(to
        ? [
            {
              uri: to,
              expected: undoing ? before : null,
              next: undoing ? null : before,
            },
          ]
        : []),
    ];
  }
  async function replayWorkspaceStep(step, undoing) {
    if (step.kind === "file") {
      const { from, to, before, op } = step;
      const transitions = workspaceFileTransition(step, undoing);
      for (const { uri, expected } of transitions)
        if ((await workspaceFileSnapshot(uri)) !== expected) return false;
      const operation = !undoing
        ? op
        : to
          ? { kind: "rename", oldUri: to, newUri: from }
          : op.kind === "create"
            ? { kind: "delete", uri: from }
            : { kind: "create", uri: from, contents: before, mode: step.mode };
      if (undoing && step.live) return restoreDeletedResource(step, operation);
      if (operation.kind === "delete") {
        const doc = documents.get(from.toString());
        const notebook = notebookDocuments.get(from.toString());
        if (step.live) {
          const live = step.live;
          if (
            doc !== live.document ||
            notebook !== live.notebook ||
            (doc && doc.getText() !== live.text) ||
            (notebook &&
              (!sameSequence(
                notebook.getCells(),
                live.cells.map(({ cell }) => cell),
              ) ||
                live.cells.some(
                  ({ cell, text, outputs }) =>
                    cell.document.getText() !== text ||
                    cell.outputs !== outputs,
                )))
          )
            return false;
        } else if (
          notebook?.isDirty ||
          (doc &&
            doc.getText() !==
              Buffer.from(transitions[0].expected ?? "", "base64").toString(
                "utf8",
              ))
        )
          return false;
      }
      const applied = await runWorkspaceResourceOperation(
        operation,
        undefined,
        true,
        step.live?.notebook
          ? {
              uri: from.toString(),
              cells: step.live.cells.map(({ cell, text }) => ({
                id: notebookCellId(cell),
                text,
              })),
            }
          : undefined,
      );
      return Array.isArray(applied) && applied.length === 1;
    }
    if (step.kind === "text") {
      const changes = [];
      for (const { uri, before, after } of step.changes) {
        const doc = await openDocument(Uri.parse(uri));
        const expected = undoing ? after : before;
        if (doc.getText() !== expected) return false;
        changes.push({
          uri,
          textBefore: expected,
          edits: [
            api.TextEdit.replace(
              new Range(new Position(0, 0), doc.positionAt(expected.length)),
              undoing ? before : after,
            ),
          ],
        });
      }
      return applyEdits({ documents: changes, historyReplay: true });
    }
    const { notebook, structure, sources, cellSnapshots } = step;
    if (notebook.isClosed) return false;
    const state = notebookState.get(notebook);
    if (
      structure &&
      ((undoing ? state.undo : state.redo).at(-1) !== structure ||
        [...cellSnapshots].some(
          ([cell, { text, outputs }]) =>
            cell.document.getText() !== text || cell.outputs !== outputs,
        ))
    )
      return false;
    const edits = sources.map(
      ({ cell, before, after, beforeRevision, afterRevision, outputs }) => ({
        cell,
        textBefore: undoing ? after : before,
        text: undoing ? before : after,
        revision: undoing ? beforeRevision : afterRevision,
        outputs,
        changes: [],
      }),
    );
    if (
      edits.some(
        ({ cell, textBefore, outputs }) =>
          cell.document.isClosed ||
          cell.document.getText() !== textBefore ||
          cell.outputs !== outputs,
      )
    )
      return false;
    if (edits.length) {
      const notebookEdits = edits.map(({ cell, textBefore, text }) => ({
        ...notebookIdentity(notebook),
        id: notebookCellId(cell),
        textBefore,
        text,
      }));
      if (
        !(await request("applyEdit", {
          documents: [],
          notebookEdits,
          historyReplay: true,
        }))
      )
        return false;
      commitNotebookWorkspaceEdit([], edits);
    }
    if (structure) replayNotebookStructure(notebook, undoing ? "undo" : "redo");
    return true;
  }
  async function replayWorkspaceEdit(direction, uri, activeText) {
    const undoing = direction === "undo";
    const stack = undoing ? workspaceUndo : workspaceRedo;
    const entry = stack.at(-1);
    if (
      !entry ||
      (uri && !workspaceHistoryUris(entry).includes(documentKey(uri)))
    )
      return null;
    const steps = undoing ? [...entry.steps].reverse() : entry.steps;
    if (uri && typeof activeText === "string") {
      let resource = documentKey(uri);
      for (const step of steps) {
        if (step.kind === "file" && step.to) {
          const before = (undoing ? step.to : step.from).toString();
          if (resource === before)
            resource = (undoing ? step.from : step.to).toString();
        }
        if (step.kind !== "text") continue;
        const change = step.changes.find((item) => item.uri === resource);
        if (!change) continue;
        if (activeText !== (undoing ? change.after : change.before))
          return null;
        break;
      }
    }
    if (replayingWorkspaceEdit) return false;
    replayingWorkspaceEdit = true;
    const completed = [];
    try {
      try {
        const simulated = new Map();
        for (const step of steps) {
          if (step.kind !== "file") continue;
          for (const { uri, expected, next } of workspaceFileTransition(
            step,
            undoing,
          )) {
            const key = uri.toString();
            const actual = simulated.has(key)
              ? simulated.get(key)
              : await workspaceFileSnapshot(uri);
            if (actual !== expected)
              throw new Error("An affected file changed on disk.");
            simulated.set(key, next);
          }
        }
        for (const step of steps) {
          if (
            !(await host.scope.run(entry.owner, () =>
              replayWorkspaceStep(step, undoing),
            ))
          )
            throw new Error(
              `The ${step.kind} step no longer matches workspace history.`,
            );
          completed.push(step);
        }
      } catch (error) {
        emit("output", {
          level: "warn",
          text: `Workspace history: ${error.message}`,
        });
        for (const step of completed.reverse())
          if (
            !(await host.scope
              .run(entry.owner, () => replayWorkspaceStep(step, !undoing))
              .catch(() => false))
          ) {
            stack.pop();
            break;
          }
        return false;
      }
      stack.pop();
      (undoing ? workspaceRedo : workspaceUndo).push(entry);
      return true;
    } finally {
      replayingWorkspaceEdit = false;
      publishWorkspaceHistory();
    }
  }
  async function applyOrderedWorkspaceEdit(edit, journal) {
    const operations = [...edit.fileOperations];
    const groups = edit.editGroups.map((group) =>
      [...group.values()].filter(([, edits]) => edits.length),
    );
    const completed = [];
    for (let index = 0; index < groups.length; index++) {
      const entries = groups[index];
      for (const [uri, edits] of entries) {
        if (
          edits.some((entry) => entry instanceof api.NotebookEdit) &&
          !notebookDocuments.has(uri.toString()) &&
          completed.some((op) => fileOperationTouches(op, uri))
        )
          await openNotebook(uri);
      }
      if (entries.length) {
        for (const [uri, edits] of entries)
          if (!isNotebookEdit([uri, edits]) && !documents.has(uri.toString()))
            await openDocument(uri);
        const applied = entries.some(isNotebookEdit)
          ? await applyMixedNotebookEdit(entries, [], journal)
          : await applyEdits(
              {
                documents: entries.map(([uri, edits]) => ({
                  uri: uri.toString(),
                  edits,
                  textBefore: documents.get(uri.toString())?.getText(),
                })),
              },
              undefined,
              journal,
            );
        if (!applied) return false;
      }
      const operation = operations[index];
      if (operation) {
        const applied = await runWorkspaceResourceOperation(
          operation,
          journal?.id,
        );
        if (!Array.isArray(applied)) return false;
        completed.push(...applied);
      }
    }
    return true;
  }
  async function applyMixedNotebookEdit(entries, files, journal) {
    const structures = [];
    const sources = [];
    const textDocuments = [];
    const notebooks = new Set();
    for (const [uri, edits] of entries) {
      const structure = edits.filter(
        (edit) => edit instanceof api.NotebookEdit,
      );
      const text = edits.filter((edit) => !(edit instanceof api.NotebookEdit));
      const key = uri.toString();
      if (structure.length) {
        const notebook = notebookDocuments.get(key);
        if (!notebook || text.length) return false;
        structures.push([uri, structure]);
        notebooks.add(notebook);
      } else if (uri.scheme === "vscode-notebook-cell") {
        const cell = notebookCellsByDocument.get(documents.get(key));
        if (!cell) return false;
        sources.push({ cell, text });
        notebooks.add(cell.notebook);
      } else {
        textDocuments.push({ uri: key, edits: text });
      }
    }
    if (
      textDocuments.some(({ uri }) => notebooks.has(notebookDocuments.get(uri)))
    )
      return false;
    const protectedResources = [
      ...[...notebookDocuments.values()].map(({ uri }) => uri),
      ...textDocuments.map(({ uri }) => Uri.parse(uri)),
    ];
    if (
      files.some((op) =>
        protectedResources.some((uri) => fileOperationTouches(op, uri)),
      )
    )
      return false;
    const states = [...notebooks].map((notebook) =>
      notebookState.get(notebook),
    );
    // Keep notebook positions stable while the workbench validates text buffers.
    for (;;) {
      const pending = states
        .map((state) => state.workspaceEdit)
        .filter(Boolean);
      if (!pending.length) break;
      await Promise.all(pending);
    }
    let release;
    const completion = new Promise((resolve) => {
      release = resolve;
    });
    for (const state of states) state.workspaceEdit = completion;
    try {
      if ([...notebooks].some((notebook) => notebook.isClosed)) return false;
      const plans = prepareNotebookStructures(structures);
      if (!plans) return false;
      const removed = new Set(
        plans.flatMap(({ notebook, ordered }) =>
          ordered.flatMap(({ edit: { range } }) => notebook.getCells(range)),
        ),
      );
      const prepared = sources.map(({ cell, text }) =>
        cell.document.isClosed || removed.has(cell)
          ? null
          : prepareNotebookSource(cell, text),
      );
      if (prepared.some((source) => !source)) return false;
      if (textDocuments.length || prepared.length || files.length) {
        const notebookTargets = new Set([
          ...plans
            .filter(({ ordered }) =>
              ordered.some(
                ({ edit: { range, newCells } }) =>
                  !range.isEmpty || newCells.length,
              ),
            )
            .map(({ notebook }) => notebook),
          ...prepared
            .filter(({ textBefore, text }) => textBefore !== text)
            .map(({ cell }) => cell.notebook),
        ]);
        const notebookEdits = [
          ...[...removed].map((cell) => ({
            ...notebookIdentity(cell.notebook),
            id: notebookCellId(cell),
            textBefore: cell.document.getText(),
          })),
          ...prepared.map(({ cell, textBefore, text }) => ({
            ...notebookIdentity(cell.notebook),
            id: notebookCellId(cell),
            textBefore,
            text,
          })),
        ];
        const accepted = await applyEdits(
          {
            documents: textDocuments.map((change) => ({
              ...change,
              textBefore: documents.get(change.uri)?.getText(),
            })),
            notebookEdits,
            notebookTargets: [...notebookTargets].map(notebookIdentity),
            ...(files.length ? { files } : {}),
          },
          undefined,
          journal,
        ).catch(() => false);
        if (!accepted) return false;
      }
      commitNotebookWorkspaceEdit(plans, prepared, journal);
      return true;
    } finally {
      for (const notebook of notebooks) {
        const state = notebookState.get(notebook);
        state.workspaceEdit = undefined;
        if (state.closePending) closeUnreportedNotebook(notebook);
      }
      release();
    }
  }
  function canSaveNotebook(notebook) {
    return (
      !notebook.isUntitled &&
      !!notebookSerializers.get(notebook.notebookType)?.serializer
        .serializeNotebook &&
      api.workspace.fs.isWritableFileSystem(notebook.uri.scheme) !== false
    );
  }
  async function saveNotebook(notebook) {
    if (notebook.isClosed || !canSaveNotebook(notebook)) return false;
    const state = notebookState.get(notebook);
    if (state.relocating) return false;
    const previous = state.saving;
    const saving = (async () => {
      if (previous) await previous.catch(() => {});
      if (notebook.isClosed) return false;
      if (!notebook.isDirty) return true;
      const { serializer, options, ext } = notebookSerializers.get(
        notebook.notebookType,
      );
      const saved = snapshotNotebookCells(state);
      const cells = notebook.getCells().map((cell) => ({
        kind: cell.kind,
        languageId: cell.document.languageId,
        value: cell.document.getText(),
        metadata: Object.fromEntries(
          Object.entries(cell.metadata ?? {}).filter(
            ([key]) => !options?.transientCellMetadata?.[key],
          ),
        ),
        outputs: options?.transientOutputs
          ? []
          : (cell.outputs ?? []).map((output) => ({
              ...output,
              items: [...output.items],
            })),
        executionSummary: cell.executionSummary,
      }));
      const data = Object.assign(new api.NotebookData(cells), {
        metadata: Object.fromEntries(
          Object.entries(notebook.metadata).filter(
            ([key]) => !options?.transientDocumentMetadata?.[key],
          ),
        ),
      });
      const bytes = await host.scope.run(ext, () =>
        serializer.serializeNotebook(
          data,
          new api.CancellationTokenSource().token,
        ),
      );
      if (state.diskBytes) {
        const onDisk = await api.workspace.fs.readFile(notebook.uri);
        if (!state.diskBytes.equals(onDisk))
          throw new Error("The notebook changed on disk.");
      }
      if (notebook.isClosed) return false;
      await api.workspace.fs.writeFile(notebook.uri, bytes);
      state.diskBytes = Buffer.from(bytes);
      state.saved = saved;
      updateNotebookDirty(notebook);
      for (const [cell, revision] of saved)
        if (
          !cell.document.isClosed &&
          cell.document.isDirty &&
          (state.revisions.get(cell) ?? 0) === revision
        )
          updateDocument(
            { uri: cell.document.uri.toString(), isDirty: false },
            "save",
          );
      event("workspace.onDidSaveNotebookDocument").fire(notebook);
      emit("notebookState", {
        ...notebookIdentity(notebook),
        dirty: notebook.isDirty,
      });
      return true;
    })();
    state.saving = saving;
    try {
      return await saving;
    } finally {
      if (state.saving === saving) state.saving = undefined;
    }
  }
  const notebookIdentity = (notebook) => ({
    uri: notebook.uri.toString(),
    session: notebookState.get(notebook)?.session,
  });
  const imageMimes = ["image/png", "image/jpeg", "image/gif", "image/webp"];
  const outputMimes = [
    ...imageMimes,
    "text/html",
    "text/markdown",
    "application/json",
    "application/vnd.code.notebook.error",
    "application/vnd.code.notebook.stderr",
    "application/vnd.code.notebook.stdout",
    "text/plain",
  ];
  function notebookOutputs(cell) {
    let remaining = 4 * 1024 * 1024;
    return (cell.outputs ?? []).slice(-100).flatMap(({ items = [] }) => {
      const mime = outputMimes.find((type) =>
        items.some((item) => item.mime === type),
      );
      if (!mime)
        return [{ mime: "text/plain", value: "Unsupported output format" }];
      const matching = items.filter((item) => item.mime === mime);
      const size = matching.reduce((total, { data }) => total + data.length, 0);
      if (size > remaining)
        return [
          { mime: "text/plain", value: "Output is too large to display" },
        ];
      remaining -= size;
      const bytes = Buffer.concat(
        matching.map(({ data }) => Buffer.from(data)),
      );
      return [
        {
          mime,
          value: imageMimes.includes(mime)
            ? bytes.toString("base64")
            : bytes.toString("utf8"),
        },
      ];
    });
  }
  function notebookControllerFor(notebook, cell) {
    return [...notebookControllers.values()]
      .filter(
        ({ controller }) =>
          controller.notebookType === notebook.notebookType &&
          typeof controller.executeHandler === "function" &&
          (!cell ||
            !controller.supportedLanguages.length ||
            controller.supportedLanguages.includes(cell.document.languageId)),
      )
      .sort(
        (a, b) =>
          (b.controller.affinities.get(notebook) ?? 0) -
          (a.controller.affinities.get(notebook) ?? 0),
      )[0];
  }
  function publishNotebookControllers(type) {
    for (const notebook of notebookDocuments.values())
      if (notebook.notebookType === type)
        emit("notebookState", {
          ...notebookIdentity(notebook),
          runnable: !!notebookControllerFor(notebook),
        });
  }
  function notebookCellChanged(cell, change, persisted = true) {
    const notebook = cell.notebook;
    if (!notebook || notebook.isClosed || cell.document?.isClosed) return;
    notebook.version++;
    if (persisted) {
      const { revisions } = notebookState.get(notebook);
      revisions.set(cell, (revisions.get(cell) ?? 0) + 1);
      notebook.isDirty = true;
    }
    event("workspace.onDidChangeNotebookDocument").fire({
      notebook,
      contentChanges: [],
      cellChanges: [{ cell, ...change }],
    });
  }
  function publishNotebookCell(cell) {
    if (!cell.notebook || cell.notebook.isClosed || cell.document?.isClosed)
      return;
    emit("notebookState", {
      ...notebookIdentity(cell.notebook),
      id: notebookCellId(cell),
      dirty: cell.notebook.isDirty,
      outputs: notebookOutputs(cell),
      running:
        notebookExecutions.has(cell) || dispatchingNotebookCells.has(cell),
    });
  }
  function requireNotebook(uri, session) {
    const notebook = notebookDocuments.get(uri);
    if (
      !notebook ||
      notebook.isClosed ||
      notebookState.get(notebook)?.session !== session
    )
      throw new Error("The notebook is no longer open.");
    return notebook;
  }
  const notebookCellPreview = (cell) => ({
    id: notebookCellId(cell),
    kind: cell.kind,
    languageId: cell.document.languageId,
    text: cell.document.getText(),
    outputs: notebookOutputs(cell),
    running: notebookExecutions.has(cell) || dispatchingNotebookCells.has(cell),
  });
  const notebookPreview = (notebook) => ({
    ...notebookIdentity(notebook),
    notebookType: notebook.notebookType,
    label: path.basename(notebook.uri.path),
    ...notebookHistoryState(notebook),
    canSave: canSaveNotebook(notebook),
    runnable: !!notebookControllerFor(notebook),
    cells: notebook.getCells().map(notebookCellPreview),
  });
  function notebookEditor(notebook, key, viewColumn = 1) {
    if (!notebookEditors.has(key))
      notebookEditors.set(key, {
        notebook,
        get selection() {
          return this.selections[0];
        },
        set selection(value) {
          this.selections = [value];
        },
        selections: [],
        visibleRanges: [],
        revealRange() {},
        viewColumn,
      });
    return notebookEditors.get(key);
  }
  function syncNotebookEditors(tabs, activeKey, diffTab) {
    const keys = new Set(tabs.map(({ key }) => key));
    const resources = new Set(tabs.map(({ uri }) => uri));
    if (diffTab?.notebookType) {
      resources.add(diffTab.original);
      resources.add(diffTab.modified);
    }
    const visible = [];
    let active;
    for (const tab of tabs) {
      const notebook = notebookDocuments.get(tab.uri);
      if (!notebook) continue;
      const editor = notebookEditor(notebook, tab.key, tab.viewColumn);
      editor.viewColumn = tab.viewColumn;
      if (tab.visible) visible.push(editor);
      if (tab.key === activeKey) active = editor;
    }
    if (!sameSequence(visibleNotebookEditors, visible)) {
      visibleNotebookEditors = visible;
      event("window.onDidChangeVisibleNotebookEditors").fire(visible);
    }
    if (activeNotebookEditor !== active) {
      activeNotebookEditor = active;
      event("window.onDidChangeActiveNotebookEditor").fire(active);
    }
    for (const key of reportedNotebookTabs)
      if (!keys.has(key)) notebookEditors.delete(key);
    const previous = reportedNotebookResources;
    reportedNotebookResources = resources;
    for (const uri of previous) {
      const notebook = notebookDocuments.get(uri);
      if (notebook) closeUnreportedNotebook(notebook);
    }
    reportedNotebookTabs = keys;
  }
  function closeUnreportedNotebook(notebook) {
    const uri = notebook.uri.toString();
    const state = notebookState.get(notebook);
    state.closePending = false;
    if (notebook.isClosed || reportedNotebookResources.has(uri)) return;
    if (state.workspaceEdit) {
      state.closePending = true;
      return;
    }
    notebookDocuments.delete(uri);
    notebook.isClosed = true;
    for (const cell of notebook.getCells()) closeNotebookCell(cell);
    event("workspace.onDidCloseNotebookDocument").fire(notebook);
  }
  async function findFiles(include, exclude, max = 10000, token) {
    const root =
      typeof include === "object"
        ? include.baseUri?.fsPath || include.base
        : host.root();
    if (!root) return [];
    const glob = typeof include === "string" ? include : include?.pattern;
    const recursive = !glob || glob.includes("**");
    const maxDepth =
      !recursive && typeof glob === "string"
        ? glob.split("/").length - 1
        : Infinity;
    const found = [];
    async function walk(dir, depth = 0) {
      if (token?.isCancellationRequested || found.length >= max) return;
      let children;
      try {
        children = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const c of children) {
        if (found.length >= max || token?.isCancellationRequested) break;
        const file = path.join(dir, c.name);
        if (
          (exclude && globMatch(exclude, file)) ||
          (exclude === undefined &&
            [".git", "node_modules", "target"].includes(c.name))
        )
          continue;
        if (c.isDirectory()) {
          if (depth < maxDepth) await walk(file, depth + 1);
        } else if (c.isFile() && (!include || globMatch(include, file)))
          found.push(Uri.file(file));
      }
    }
    await walk(root, 0);
    return found;
  }
  function watchFiles(pattern, ignoreCreate, ignoreChange, ignoreDelete) {
    const created = new EventEmitter(),
      changed = new EventEmitter(),
      deleted = new EventEmitter();
    const root =
      typeof pattern === "object"
        ? pattern.baseUri?.fsPath || pattern.base
        : host.root();
    const listeners = [];
    let stopped = false,
      known = new Set();
    const ext = own();
    let chain = Promise.resolve();
    const ready = root
      ? findFiles(pattern, null, 100000).then((files) => {
          known = new Set(files.map((u) => u.fsPath));
        })
      : Promise.resolve();
    if (root && fs.existsSync(root)) {
      try {
        const watcher = fs.watch(root, { recursive: true }, (_kind, name) => {
          if (!name || stopped) return;
          const file = path.join(root, String(name));
          if (!globMatch(pattern, file)) return;
          chain = chain
            .then(() => ready)
            .then(async () => {
              const exists = await fs.promises.stat(file).then(
                (s) => s.isFile(),
                () => false,
              );
              if (stopped) return;
              const previous = known.has(file);
              if (exists) known.add(file);
              else known.delete(file);
              const uri = Uri.file(file);
              host.scope.run(ext, () => {
                if (!previous && exists && !ignoreCreate) created.fire(uri);
                else if (previous && !exists && !ignoreDelete)
                  deleted.fire(uri);
                else if (exists && !ignoreChange) changed.fire(uri);
              });
            })
            .catch((e) => console.error(e));
        });
        listeners.push(watcher);
      } catch (error) {
        console.warn("File watcher:", error.message);
      }
    }
    const dispose = () => {
      stopped = true;
      listeners.forEach((w) => w.close());
      created.dispose();
      changed.dispose();
      deleted.dispose();
      watcherDisposables.delete(dispose);
    };
    watcherDisposables.add(dispose);
    return {
      onDidCreate: created.event,
      onDidChange: changed.event,
      onDidDelete: deleted.event,
      ignoreCreateEvents: !!ignoreCreate,
      ignoreChangeEvents: !!ignoreChange,
      ignoreDeleteEvents: !!ignoreDelete,
      dispose,
    };
  }
  let workspaceFoldersOverride = undefined;
  const onDidGrantWorkspaceTrustEmitter = event("workspace.trust");
  Object.defineProperties(api.workspace, {
    isTrusted: { get: () => true },
    workspaceFile: { get: () => undefined },
    name: {
      get: () => api.workspace.workspaceFolders?.[0]?.name,
      configurable: true,
      enumerable: true,
    },
    notebookDocuments: { get: () => [...notebookDocuments.values()] },
    workspaceFolders: {
      get: () => {
        if (workspaceFoldersOverride !== undefined)
          return workspaceFoldersOverride;
        const root = host.root();
        return root
          ? [
              {
                uri: Uri.file(root),
                name: host.workspaceName() || path.basename(root),
                index: 0,
              },
            ]
          : undefined;
      },
      configurable: true,
      enumerable: true,
    },
  });
  Object.assign(api.workspace, {
    onDidGrantWorkspaceTrust: onDidGrantWorkspaceTrustEmitter.event,
    async requestWorkspaceTrust(options) {
      return true;
    },
    openTextDocument: openDocument,
    openUntitledTextDocument: (options) => openDocument(options),
    findFiles,
    createFileSystemWatcher: watchFiles,
    getWorkspaceFolder(uri) {
      if (!uri) return undefined;
      const fsPath = uri.fsPath || (typeof uri === "string" ? uri : "");
      if (!fsPath) return undefined;
      const folders = api.workspace.workspaceFolders;
      if (!folders || !folders.length) return undefined;
      let bestMatch = undefined;
      let longestLen = -1;
      for (const folder of folders) {
        const root = folder.uri?.fsPath;
        if (!root) continue;
        const relative = path.relative(root, fsPath);
        if (
          relative !== ".." &&
          !relative.startsWith(".." + path.sep) &&
          !path.isAbsolute(relative)
        ) {
          if (root.length > longestLen) {
            longestLen = root.length;
            bestMatch = folder;
          }
        }
      }
      return bestMatch;
    },
    asRelativePath(value, includeWorkspaceFolder) {
      const fsPath = typeof value === "string" ? value : value?.fsPath;
      if (!fsPath) return String(value ?? "");
      const folder = api.workspace.getWorkspaceFolder(
        typeof value === "string" ? Uri.file(value) : value,
      );
      if (folder?.uri?.fsPath) {
        const rel = path.relative(folder.uri.fsPath, fsPath);
        if (
          includeWorkspaceFolder &&
          api.workspace.workspaceFolders &&
          api.workspace.workspaceFolders.length > 1
        ) {
          return path.join(folder.name, rel);
        }
        return rel;
      }
      const root = host.root();
      return root ? path.relative(root, fsPath) : String(fsPath);
    },
    updateWorkspaceFolders(start, deleteCount, ...workspaceFoldersToAdd) {
      start = Math.max(0, Number(start) || 0);
      deleteCount =
        deleteCount === undefined || deleteCount === null
          ? 0
          : Math.max(0, Number(deleteCount) || 0);
      const current = api.workspace.workspaceFolders
        ? [...api.workspace.workspaceFolders]
        : [];
      const removed = current.slice(start, start + deleteCount);
      const added = (workspaceFoldersToAdd || []).map((f, i) => ({
        uri: f.uri,
        name: f.name || path.basename(f.uri.fsPath),
        index: start + i,
      }));
      current.splice(start, deleteCount, ...added);
      current.forEach((f, idx) => {
        f.index = idx;
      });
      workspaceFoldersOverride = current.length > 0 ? current : undefined;
      event("workspace.onDidChangeWorkspaceFolders").fire({ added, removed });
      return true;
    },
    registerTextDocumentContentProvider(scheme, provider) {
      const entry = {
        provideTextDocumentContent: scoped(
          provider.provideTextDocumentContent.bind(provider),
        ),
      };
      const subscription = register(contentProviders, scheme, entry);
      const revisions = new Map();
      const change = provider.onDidChange?.(async (uri) => {
        const key = uri.toString(),
          revision = (revisions.get(key) ?? 0) + 1;
        revisions.set(key, revision);
        if (!documents.has(key) || uri.scheme !== scheme) return;
        try {
          const text = await entry.provideTextDocumentContent(
            uri,
            new api.CancellationTokenSource().token,
          );
          if (
            contentProviders.get(scheme) !== entry ||
            revisions.get(key) !== revision ||
            !documents.has(key)
          )
            return;
          const doc = updateDocument({
            uri: key,
            text,
            languageId: documents.get(key).languageId,
          });
          emit("documentContent", {
            uri: key,
            text: doc.getText(),
            readOnly: true,
          });
        } catch (error) {
          emit("output", {
            text: `Content provider ${scheme}: ${error.message}`,
          });
        }
      });
      return new Disposable(() => {
        subscription.dispose();
        change?.dispose();
        revisions.clear();
      });
    },
    registerFileSystemProvider(scheme, provider, options = {}) {
      if (scheme === "file")
        throw new Error("The built-in file provider cannot be replaced");
      return register(fileProviders, scheme, { provider, options, ext: own() });
    },
    async applyEdit(edit) {
      if (replayingWorkspaceEdit) return false;
      const entries = edit.entries();
      const journal =
        edit.fileOperations.length &&
        (entries.some(([, edits]) => edits.length) ||
          edit.fileOperations.some(
            (op) => op.kind === "delete" && liveResourceChanges(op).length,
          ))
          ? { id: String(++serial), owner: own(), steps: [], valid: true }
          : undefined;
      if (journal) workspaceJournals.set(journal.id, journal);
      let success = false;
      try {
        if (
          edit.fileOperations.some(
            (op) =>
              (op.kind !== "create" && liveResourceChanges(op).length > 0) ||
              entries.some(
                ([uri, edits]) => edits.length && fileOperationTouches(op, uri),
              ),
          )
        ) {
          await Promise.resolve();
          return (success = await applyOrderedWorkspaceEdit(
            edit,
            journal,
          ).catch(() => false));
        }
        if (entries.some(isNotebookEdit)) {
          await Promise.resolve();
          return (success = await applyMixedNotebookEdit(
            entries,
            edit.fileOperations,
            journal,
          ));
        }
        return (success = await applyEdits(
          {
            documents: entries.map(([uri, edits]) => ({
              uri: uri.toString(),
              edits,
            })),
            files: edit.fileOperations,
          },
          undefined,
          journal,
        ));
      } finally {
        if (journal) {
          workspaceJournals.delete(journal.id);
          const created = new Set();
          for (const step of journal.steps) {
            if (step.kind !== "file") continue;
            if (step.op.kind === "create") created.add(step.from.toString());
            if (step.to && created.delete(step.from.toString()))
              created.add(step.to.toString());
          }
          if (
            success &&
            journal.valid &&
            journal.steps.some(({ kind }) => kind === "file") &&
            journal.steps.some((step) => step.kind !== "file" || step.live) &&
            !journal.steps.some(
              (step) =>
                step.kind === "notebook" &&
                created.has(step.notebook.uri.toString()),
            )
          ) {
            workspaceUndo.push(journal);
            if (workspaceUndo.length > 10) workspaceUndo.shift();
            workspaceRedo.length = 0;
            publishWorkspaceHistory();
          } else if (success && workspaceRedo.length) {
            workspaceRedo.length = 0;
            publishWorkspaceHistory();
          }
        }
      }
    },
    saveAll: () => request("saveAll"),
    save: (uri) => request("saveDocument", { uri: uri?.toString() }),
    saveAs: (uri) => request("saveDocumentAs", { uri: uri?.toString() }),
    registerTimelineProvider(scheme, provider) {
      const id = "timeline-" + ++serial;
      timelineProviders.set(id, { scheme, provider, ext: own() });
      const sub = provider.onDidChange?.(
        scoped((e) => emit("timelineChanged", { id, event: e })),
      );
      return new Disposable(() => {
        sub?.dispose();
        timelineProviders.delete(id);
      });
    },
    registerTaskProvider: (type, provider) =>
      api.tasks.registerTaskProvider(type, provider),
    registerNotebookSerializer(notebookType, serializer, options) {
      return register(notebookSerializers, notebookType, {
        serializer,
        options,
        ext: own(),
      });
    },
    openNotebookDocument: (uriOrType, data) => openNotebook(uriOrType, data),
  });
  const saveParticipants = new Set();
  api.workspace.onWillSaveTextDocument = (listener, self, disposables) => {
    const owner = own();
    const participant = {
      owner,
      failures: 0,
      notify: scoped((event) => listener.call(self, event), owner),
    };
    saveParticipants.add(participant);
    const disposable = new Disposable(() =>
      saveParticipants.delete(participant),
    );
    disposables?.push(disposable);
    return disposable;
  };
  for (const name of [
    "onDidSaveTextDocument",
    "onDidChangeWorkspaceFolders",
    "onDidCreateFiles",
    "onDidDeleteFiles",
    "onDidRenameFiles",
    "onWillCreateFiles",
    "onWillDeleteFiles",
    "onWillRenameFiles",
    "onDidGrantWorkspaceTrust",
    "onDidOpenNotebookDocument",
    "onDidChangeNotebookDocument",
    "onDidCloseNotebookDocument",
    "onDidSaveNotebookDocument",
  ])
    api.workspace[name] = event("workspace." + name).event;
  const localFs = api.workspace.fs;
  Object.assign(localFs, {
    delete: (uri, options) =>
      fs.promises.rm(uri.fsPath, {
        recursive: !!options?.recursive,
        force: false,
      }),
    rename: (a, b, options) => {
      if (!options?.overwrite && fs.existsSync(b.fsPath))
        throw api.FileSystemError.FileExists(b);
      return fs.promises.rename(a.fsPath, b.fsPath);
    },
    copy: (a, b, options) =>
      fs.promises.cp(a.fsPath, b.fsPath, {
        recursive: true,
        force: !!options?.overwrite,
        errorOnExist: !options?.overwrite,
      }),
    writeFile: (uri, content, options) =>
      fs.promises.writeFile(uri.fsPath, content, {
        flag: options?.overwrite === false ? "wx" : "w",
        mode: options?.mode,
      }),
    isWritableFileSystem: (scheme) =>
      scheme === "file"
        ? true
        : fileProviders.has(scheme)
          ? !fileProviders.get(scheme).options.isReadonly
          : undefined,
  });
  api.workspace.fs = new Proxy(localFs, {
    get: (target, key) => {
      const fn = target[key];
      if (typeof fn !== "function" || key === "isWritableFileSystem") return fn;
      return async (...args) => {
        const scheme = args[0]?.scheme;
        if (scheme === "file") {
          if (
            (key === "copy" || key === "rename") &&
            args[1]?.scheme !== "file"
          )
            throw api.FileSystemError.Unavailable(
              "Cross-filesystem operations are not supported",
            );
          try {
            return await fn(...args);
          } catch (error) {
            const translated = {
              ENOENT: "FileNotFound",
              EEXIST: "FileExists",
              EACCES: "NoPermissions",
              EPERM: "NoPermissions",
              EISDIR: "FileIsADirectory",
              ENOTDIR: "FileNotADirectory",
            }[error.code];
            if (translated) throw api.FileSystemError[translated](args[0]);
            throw error;
          }
        }
        if (typeof scheme === "string" && !fileProviders.has(scheme))
          await host.activateEvent("onFileSystem:" + scheme);
        const entry = fileProviders.get(scheme);
        if (!entry || typeof entry.provider[key] !== "function")
          throw api.FileSystemError.Unavailable(
            `No filesystem provider for ${scheme}`,
          );
        if (
          entry.options.isReadonly &&
          ["writeFile", "delete", "rename", "copy", "createDirectory"].includes(
            key,
          )
        )
          throw api.FileSystemError.NoPermissions("Filesystem is read-only");
        if ((key === "copy" || key === "rename") && args[1]?.scheme !== scheme)
          throw api.FileSystemError.Unavailable(
            "Cross-filesystem operations are not supported",
          );
        if (key === "writeFile") {
          const [uri, content, options] = args;
          return host.scope.run(entry.ext, () =>
            entry.provider.writeFile(uri, content, {
              create: true,
              overwrite: options?.overwrite ?? true,
            }),
          );
        }
        return host.scope.run(entry.ext, () => entry.provider[key](...args));
      };
    },
  });
  function readOnlyDocument(uri) {
    return (
      contentProviders.has(uri.scheme) ||
      (uri.scheme !== "file" &&
        uri.scheme !== "untitled" &&
        api.workspace.fs.isWritableFileSystem(uri.scheme) !== true)
    );
  }
  for (const name of [
    "onDidChangeActiveTextEditor",
    "onDidChangeVisibleTextEditors",
    "onDidChangeTextEditorSelection",
    "onDidChangeTextEditorVisibleRanges",
    "onDidChangeTextEditorOptions",
    "onDidChangeTextEditorViewColumn",
    "onDidChangeActiveColorTheme",
    "onDidChangeWindowState",
    "onDidOpenTerminal",
    "onDidCloseTerminal",
    "onDidChangeActiveTerminal",
    "onDidChangeTerminalState",
    "onDidChangeTerminalShellIntegration",
    "onDidStartTerminalShellExecution",
    "onDidEndTerminalShellExecution",
    "onDidChangeActiveNotebookEditor",
    "onDidChangeVisibleNotebookEditors",
    "onDidChangeNotebookEditorSelection",
    "onDidChangeNotebookEditorVisibleRanges",
  ])
    api.window[name] = event("window." + name).event;
  const tabChanged = event("tabs"),
    groupChanged = event("tabGroups");
  const tabModels = new WeakMap();
  const groupModels = new WeakMap();
  function readonlyHandle(model, models) {
    const handle = Object.freeze(
      Object.defineProperties(
        {},
        Object.fromEntries(
          Object.keys(model).map((key) => [
            key,
            { enumerable: true, get: () => model[key] },
          ]),
        ),
      ),
    );
    models.set(handle, model);
    return handle;
  }
  function makeTabGroup(viewColumn, isActive = false) {
    return readonlyHandle(
      {
        isActive,
        viewColumn,
        tabs: Object.freeze([]),
        activeTab: undefined,
      },
      groupModels,
    );
  }
  const primaryTabGroup = makeTabGroup(1, true);
  let tabGroups = Object.freeze([primaryTabGroup]);
  let activeTabGroup = primaryTabGroup;
  const sameSequence = (previous, next, equal = (a, b) => a === b) =>
    previous.length === next.length &&
    previous.every((item, index) => equal(item, next[index]));
  const reportedSelections = new WeakMap();
  function updateTabs(snapshots, activeKey) {
    const previousGroups = tabGroups;
    const groupsByColumn = new Map(
      previousGroups.map((group) => [group.viewColumn, group]),
    );
    const previousTabs = new Map(
      previousGroups.flatMap((group) =>
        group.tabs.map((tab) => [tabModels.get(tab).key, tab]),
      ),
    );
    const groupEntries = new Map([[primaryTabGroup, []]]);
    for (const entry of snapshots) {
      const column = entry.column === 2 ? 2 : 1;
      let group = groupsByColumn.get(column);
      if (!group) {
        group = makeTabGroup(column);
        groupsByColumn.set(column, group);
      }
      if (!groupEntries.has(group)) groupEntries.set(group, []);
      groupEntries.get(group).push(entry);
    }
    tabGroups = Object.freeze([...groupEntries.keys()]);
    const focusedGroup = [...groupEntries].find(([, entries]) =>
      entries.some(({ key }) => key === activeKey),
    )?.[0];
    activeTabGroup =
      focusedGroup ??
      (groupEntries.has(activeTabGroup) ? activeTabGroup : primaryTabGroup);
    const groups = { opened: [], closed: [], changed: [] };
    const tabs = { opened: [], closed: [], changed: new Set() };
    for (const [group, entries] of groupEntries) {
      const selected =
        entries.find(({ key }) => key === activeKey) ??
        entries.find(({ visible }) => visible);
      const next = entries.map((entry) => {
        const { key, label, isDirty } = entry;
        const isActive = entry === selected;
        const tab = previousTabs.get(key);
        previousTabs.delete(key);
        if (!tab) {
          const opened = readonlyHandle(
            {
              input: entry.input(),
              label,
              isActive,
              isDirty,
              isPinned: true,
              isPreview: false,
              group,
            },
            tabModels,
          );
          tabModels.get(opened).key = key;
          tabModels.get(opened).inputUri = entry.inputUri;
          tabs.opened.push(opened);
          return opened;
        }
        const model = tabModels.get(tab);
        const inputChanged = model.inputUri !== entry.inputUri;
        if (
          inputChanged ||
          tab.label !== label ||
          tab.isActive !== isActive ||
          tab.isDirty !== isDirty ||
          tab.group !== group
        ) {
          Object.assign(model, {
            label,
            isActive,
            isDirty,
            group,
          });
          if (inputChanged) {
            model.input = entry.input();
            model.inputUri = entry.inputUri;
          }
          tabs.changed.add(tab);
        }
        return tab;
      });
      const isActive = group === activeTabGroup;
      const activeTab = next.find((tab) => tab.isActive);
      if (!sameSequence(group.tabs, next)) {
        const oldSet = new Set(group.tabs),
          nextSet = new Set(next);
        const stayingBefore = group.tabs.filter((tab) => nextSet.has(tab));
        next
          .filter((tab) => oldSet.has(tab))
          .forEach((tab, index) => {
            if (tab !== stayingBefore[index]) tabs.changed.add(tab);
          });
      }
      if (!previousGroups.includes(group)) groups.opened.push(group);
      else if (
        group.isActive !== isActive ||
        group.activeTab !== activeTab ||
        !sameSequence(group.tabs, next)
      )
        groups.changed.push(group);
      Object.assign(groupModels.get(group), {
        tabs: Object.freeze(next),
        activeTab,
        isActive,
      });
    }
    for (const group of previousGroups)
      if (!groupEntries.has(group)) {
        Object.assign(groupModels.get(group), {
          tabs: Object.freeze([]),
          activeTab: undefined,
          isActive: false,
        });
        groups.closed.push(group);
      }
    tabs.closed = [...previousTabs.values()];
    if (groups.opened.length || groups.closed.length || groups.changed.length)
      groupChanged.fire(groups);
    if (tabs.opened.length || tabs.closed.length || tabs.changed.size)
      tabChanged.fire({ ...tabs, changed: [...tabs.changed] });
  }
  Object.defineProperties(api.window, {
    activeTextEditor: { get: () => activeEditor },
    visibleTextEditors: { get: () => editors },
    activeColorTheme: { get: () => theme },
    state: { get: () => ({ focused, active: focused }) },
    terminals: { get: () => terminals },
    activeTerminal: { get: () => terminals.find((t) => t._active) },
    activeNotebookEditor: { get: () => activeNotebookEditor },
    visibleNotebookEditors: { get: () => visibleNotebookEditors },
  });
  Object.assign(api.window, {
    tabGroups: {
      get all() {
        return tabGroups;
      },
      get activeTabGroup() {
        return activeTabGroup;
      },
      onDidChangeTabs: tabChanged.event,
      onDidChangeTabGroups: groupChanged.event,
      async close(items, preserveFocus) {
        const targets = Array.isArray(items) ? items : [items];
        const openTabs = new Set(tabGroups.flatMap((group) => group.tabs));
        if (
          targets.some(
            (item) => !tabGroups.includes(item) && !openTabs.has(item),
          )
        )
          throw new Error("Cannot close a tab or group that is no longer open");
        const requested = targets.flatMap((item) =>
          tabGroups.includes(item) ? item.tabs : [item],
        );
        if (!requested.length) return true;
        return request("closeTabs", {
          tabs: [...new Set(requested.map((tab) => tabModels.get(tab).key))],
          preserveFocus: !!preserveFocus,
        });
      },
    },
    createTextEditorDecorationType(options) {
      const key = "decoration-" + ++serial;
      emit("decorationType", { key, options });
      return { key, dispose: () => emit("decorationTypeRemoved", { key }) };
    },
    showTextDocument: async (value, options, preserveFocus) => {
      if (typeof options === "number")
        options = { viewColumn: options, preserveFocus: !!preserveFocus };
      const doc = await openDocument(Uri.isUri(value?.uri) ? value.uri : value);
      const shown = await request("showDocument", {
        uri: doc.uri.toString(),
        text: doc.getText(),
        readOnly: readOnlyDocument(doc.uri),
        languageId: doc.languageId,
        options,
      });
      if (shown === false)
        throw new Error(`Could not show document ${doc.uri}`);
      if (shown && typeof shown === "object") return makeEditor(doc, shown);
      return activeEditor?.document === doc
        ? activeEditor
        : makeEditor(doc, {
            viewColumn:
              options?.viewColumn === -2 ? 2 : (options?.viewColumn ?? 1),
          });
    },
    async showNotebookDocument(notebook, options) {
      if (notebook.isClosed)
        throw new Error(`Notebook ${notebook.uri} is closed`);
      const shown = await request("showNotebook", {
        notebook: notebookPreview(notebook),
        options,
      });
      if (!shown) throw new Error(`Could not show notebook ${notebook.uri}`);
      const editor = notebookEditor(notebook, shown.key, shown.viewColumn);
      if (options?.selections) editor.selections = options.selections;
      return editor;
    },
    registerUriHandler: (handler) =>
      register(uriHandlers, own().id, {
        handleUri: scoped(handler.handleUri.bind(handler)),
      }),
    registerCustomEditorProvider: (id, provider) =>
      register(customEditors, id, { provider, ext: own() }),
    registerWebviewPanelSerializer: (id, serializer) =>
      register(serializers, id, { serializer, ext: own() }),
    registerFileDecorationProvider(provider) {
      const id = "decoration-provider-" + ++serial;
      fileDecorationProviders.set(id, provider);
      const sub = provider.onDidChangeFileDecorations?.(
        scoped((uris) => emit("fileDecorationsChanged", { uris })),
      );
      return new Disposable(() => {
        sub?.dispose();
        fileDecorationProviders.delete(id);
      });
    },
    registerTerminalProfileProvider(id, provider) {
      terminalProfileProviders.set(id, provider);
      return new Disposable(() => terminalProfileProviders.delete(id));
    },
    registerTerminalLinkProvider(provider) {
      terminalLinkProviders.add(provider);
      return new Disposable(() => terminalLinkProviders.delete(provider));
    },
    withProgress: async (options, task) => {
      const ext = own(),
        id = "progress-" + ++serial;
      const source = new api.CancellationTokenSource();
      const cancellable =
        options?.location === api.ProgressLocation.Notification &&
        options?.cancellable === true;
      progressTasks.set(id, { source, cancellable });
      emit("progressStart", {
        id,
        extension: ext.id,
        title: options?.title || ext.manifest.displayName || ext.id,
        location: options?.location,
        cancellable,
      });
      try {
        return await task(
          {
            report(value) {
              if (!progressTasks.has(id)) return;
              emit("progressReport", {
                id,
                message:
                  typeof value?.message === "string"
                    ? value.message
                    : undefined,
                increment: Number.isFinite(value?.increment)
                  ? value.increment
                  : undefined,
              });
            },
          },
          source.token,
        );
      } finally {
        progressTasks.delete(id);
        source.dispose();
        emit("progressEnd", { id });
      }
    },
    showQuickPick: quickInput.showQuickPick,
    showInputBox: quickInput.showInputBox,
    showOpenDialog: async (options) => {
      const values = await request("openDialog", { options });
      return values?.map(Uri.parse);
    },
    showSaveDialog: async (options) => {
      const value = await request("saveDialog", { options });
      return value ? Uri.parse(value) : undefined;
    },
    showWorkspaceFolderPick: async (options) => {
      const folders = api.workspace.workspaceFolders;
      if (!folders || folders.length === 0) return undefined;
      if (folders.length === 1 && !options?.ignoreFocusOut) return folders[0];
      const items = folders.map((f) => ({
        label: f.name,
        description: f.uri.fsPath,
        folder: f,
      }));
      const picked = await api.window.showQuickPick(items, {
        placeHolder: options?.placeHolder || "Select workspace folder",
        ignoreFocusOut: options?.ignoreFocusOut,
      });
      return picked ? picked.folder : undefined;
    },
    createStatusBarItem(id, alignment, priority) {
      if (typeof id !== "string") {
        priority = alignment;
        alignment = id;
        id = "status-" + ++serial;
      }
      const key = own().id + ":" + id;
      const item = {
        id,
        alignment,
        priority,
        text: "",
        tooltip: "",
        command: undefined,
        color: undefined,
        backgroundColor: undefined,
        accessibilityInformation: undefined,
        name: id,
        _visible: false,
        show() {
          this._visible = true;
          emit("statusBar", { ...this, key, visible: true });
        },
        hide() {
          this._visible = false;
          emit("statusBar", { key, visible: false });
        },
        dispose() {
          emit("statusBar", { key, visible: false });
        },
      };
      return new Proxy(item, {
        set(target, property, value) {
          target[property] = value;
          if (target._visible)
            emit("statusBar", { ...target, key, visible: true });
          return true;
        },
      });
    },
    setStatusBarMessage(text, timeout) {
      emit("statusMessage", { text });
      const d = new Disposable(() => emit("statusMessage", { text: "" }));
      if (typeof timeout === "number")
        setTimeout(() => d.dispose(), timeout).unref();
      else timeout?.finally(() => d.dispose());
      return d;
    },
  });
  for (const [method, kind] of [
    ["showInformationMessage", "info"],
    ["showWarningMessage", "warning"],
    ["showErrorMessage", "error"],
  ])
    api.window[method] = async (message, ...items) => {
      const options =
        typeof items[0] === "object" && !("title" in items[0])
          ? items.shift()
          : {};
      if (!items.length && !options.modal) {
        emit("notification", { message, kind });
        return;
      }
      const answer = await request("message", {
        message,
        kind,
        options,
        items: items.map((i) => (typeof i === "string" ? { title: i } : i)),
      });
      return items[answer];
    };
  function activateTerminal(terminal) {
    const previous = terminals.find((item) => item._active);
    for (const item of terminals) item._active = item === terminal;
    if (previous !== terminal)
      event("window.onDidChangeActiveTerminal").fire(terminal);
  }
  function closeTerminal(terminal, exitCode, reason = 2, closePty = true) {
    if (terminal._closed) return;
    terminal._closed = true;
    if (terminal._active) activateTerminal(undefined);
    terminal._resolvePid(undefined);
    terminal.exitStatus = { code: exitCode, reason };
    const index = terminals.indexOf(terminal);
    if (index >= 0) terminals.splice(index, 1);
    if (closePty && terminal._pty) {
      try {
        host.scope.run(terminal._ext, () => terminal._pty.close());
      } catch (error) {
        emit("output", { text: `Pseudoterminal close: ${error.message}` });
      }
    }
    for (const subscription of terminal._ptySubscriptions ?? [])
      subscription?.dispose();
    event("window.onDidCloseTerminal").fire(terminal);
  }
  function pseudoInput(terminal, text) {
    if (terminal._closed || !terminal._pty) return Promise.resolve();
    if (!terminal.state.isInteractedWith) {
      terminal.state = { isInteractedWith: true };
      event("window.onDidChangeTerminalState").fire(terminal);
    }
    if (!terminal._ptyReady) {
      if (terminal._inputBytes + text.length > 1024 * 1024)
        return Promise.reject(new Error("Pseudoterminal input queue is full"));
      terminal._pendingInput.push(text);
      terminal._inputBytes += text.length;
      return Promise.resolve();
    }
    const work = terminal._inputTail
      .catch(() => {})
      .then(() => {
        if (!terminal._closed)
          return host.scope.run(terminal._ext, () =>
            terminal._pty.handleInput?.(text),
          );
      });
    terminal._inputTail = work;
    return work;
  }
  api.window.createTerminal = function (name, shellPath, shellArgs) {
    const options =
      typeof name === "object" ? { ...name } : { name, shellPath, shellArgs };
    const ext = own();
    options.env = { ...options.env };
    for (const collection of environments.values())
      for (const [key, mutation] of collection) {
        const before = options.env[key] ?? process.env[key] ?? "";
        options.env[key] =
          mutation.type === 1
            ? mutation.value
            : mutation.type === 2
              ? before + mutation.value
              : mutation.value + before;
      }
    const id = "extension-terminal-" + ++serial;
    let resolvePid;
    const terminal = {
      name: options.name || "Extension terminal",
      creationOptions: options,
      exitStatus: undefined,
      state: { isInteractedWith: false },
      _active: false,
      _closed: false,
      _ext: ext,
      _pty: options.pty,
      _ptyOpened: false,
      _ptyReady: false,
      _pendingInput: [],
      _inputBytes: 0,
      _pendingOutput: [],
      _outputBytes: 0,
      _inputTail: Promise.resolve(),
      processId: new Promise((resolve) => (resolvePid = resolve)),
      sendText(text, addNewLine = true) {
        const data = text + (addNewLine ? "\r" : "");
        if (terminal._closed) return;
        if (terminal._pty)
          void pseudoInput(terminal, data).catch((error) =>
            emit("output", { text: error.message }),
          );
        else emit("terminalInput", { id, text: data });
      },
      show(preserveFocus) {
        if (terminal._closed) return;
        activateTerminal(terminal);
        emit("terminalShow", { id, preserveFocus });
      },
      hide() {
        if (terminal._active) activateTerminal(undefined);
        emit("terminalHide", { id });
      },
      dispose() {
        closeTerminal(terminal, undefined, 4);
        emit("terminalClose", { id });
      },
    };
    Object.defineProperty(terminal, "_id", { value: id });
    Object.defineProperty(terminal, "_resolvePid", { value: resolvePid });
    terminals.push(terminal);
    if (options.pty) {
      resolvePid(undefined);
      terminal._ptySubscriptions = [
        options.pty.onDidWrite?.((value) => {
          if (terminal._closed) return;
          const text = String(value);
          if (terminal._ptyOpened) emit("pseudoTerminalOutput", { id, text });
          else {
            terminal._pendingOutput.push(text);
            terminal._outputBytes += text.length;
            while (
              terminal._outputBytes > 1024 * 1024 &&
              terminal._pendingOutput.length
            )
              terminal._outputBytes -= terminal._pendingOutput.shift().length;
          }
        }),
        options.pty.onDidClose?.((code) => {
          closeTerminal(
            terminal,
            typeof code === "number" ? code : undefined,
            2,
            false,
          );
          emit("terminalClose", { id, exitCode: code });
        }),
        options.pty.onDidChangeName?.((value) => {
          if (!terminal._closed) {
            terminal.name = String(value);
            emit("terminalName", { id, name: terminal.name });
          }
        }),
      ];
    }
    const { pty, ...publicOptions } = options;
    emit("terminalCreate", {
      id,
      options: { ...publicOptions, pseudoterminal: !!pty },
    });
    event("window.onDidOpenTerminal").fire(terminal);
    return terminal;
  };
  const activeSourceControls = new Map();
  const quickDiffProviders = new Map();
  const workbenchCommands = {
    "workbench.action.quickOpen": "files",
    "workbench.action.showCommands": "commands",
    "workbench.action.toggleSidebarVisibility": "sidebar",
    "workbench.action.togglePanel": "terminal",
    "workbench.action.toggleZenMode": "focus",
    "workbench.action.focusActiveEditorGroup": "focus-editor",
    "workbench.action.focusFirstEditorGroup": "focus-editor",
    "workbench.action.terminal.focus": "focus-terminal",
    "workbench.action.terminal.toggleTerminal": "focus-terminal",
    "workbench.action.terminal.new": "new-terminal",
    "workbench.action.terminal.split": "split-terminal",
    "workbench.action.terminal.kill": "close-terminal",
    "workbench.action.files.saveAll": "save-all",
    "workbench.action.files.newUntitledFile": "new",
    "workbench.action.files.openFolder": "open",
    "workbench.action.splitEditorRight": "split",
    "workbench.action.nextEditor": "next-tab",
    "workbench.action.previousEditor": "previous-tab",
    "workbench.action.closeAllEditors": "close-all",
    "workbench.action.findInFiles": "global",
    "workbench.action.gotoLine": "goto",
    "workbench.action.reloadWindow": "reload",
    "editor.action.formatDocument": "format",
    "editor.action.revealDefinition": "definition",
    "editor.action.referenceSearch.trigger": "references",
    "editor.action.findReferences": "references",
    "editor.action.rename": "rename",
    "editor.action.triggerParameterHints": "signature-help",
    "editor.action.toggleWordWrap": "wrap",
    "actions.find": "find",
  };
  const providerCommands = {
    "vscode.executeHoverProvider": "provideHover",
    "vscode.executeDefinitionProvider": "provideDefinition",
    "vscode.executeDeclarationProvider": "provideDeclaration",
    "vscode.executeTypeDefinitionProvider": "provideTypeDefinition",
    "vscode.executeImplementationProvider": "provideImplementation",
    "vscode.executeReferenceProvider": "provideReferences",
    "vscode.executeDocumentSymbolProvider": "provideDocumentSymbols",
    "vscode.executeWorkspaceSymbolProvider": "provideWorkspaceSymbols",
    "vscode.executeCompletionItemProvider": "provideCompletionItems",
    "vscode.executeCodeActionProvider": "provideCodeActions",
    "vscode.executeFormatDocumentProvider": "provideDocumentFormattingEdits",
    "vscode.executeFormatRangeProvider": "provideDocumentRangeFormattingEdits",
    "vscode.executeCodeLensProvider": "provideCodeLenses",
    "vscode.executeDocumentHighlights": "provideDocumentHighlights",
    "vscode.executeInlayHintProvider": "provideInlayHints",
    "vscode.executeSignatureHelpProvider": "provideSignatureHelp",
    "vscode.executeDocumentLinkProvider": "provideDocumentLinks",
    "vscode.executeSelectionRangeProvider": "provideSelectionRanges",
    "vscode.executeDocumentRenameProvider": "provideRenameEdits",
    "vscode.executeFoldingRangeProvider": "provideFoldingRanges",
    "vscode.executeDocumentColorProvider": "provideDocumentColors",
    "vscode.executeColorPresentationProvider": "provideColorPresentations",
    "vscode.prepareCallHierarchy": "prepareCallHierarchy",
    "vscode.provideIncomingCalls": "provideIncomingCalls",
    "vscode.provideOutgoingCalls": "provideOutgoingCalls",
    "vscode.prepareTypeHierarchy": "prepareTypeHierarchy",
    "vscode.provideSupertypes": "provideSupertypes",
    "vscode.provideSubtypes": "provideSubtypes",
  };
  const getCommands = api.commands.getCommands;
  api.commands.getCommands = async (filterInternal = false) =>
    [
      ...new Set([
        ...(await getCommands()),
        ...[...extensions.values()].flatMap((extension) =>
          (extension.manifest?.contributes?.commands ?? []).map(
            (command) => command.command,
          ),
        ),
        ...Object.keys(workbenchCommands),
        ...Object.keys(providerCommands),
        "setContext",
        "vscode.open",
        "vscode.openWith",
        "vscode.diff",
        "vscode.executeQuickDiffProvider",
        "workbench.action.files.save",
        "workbench.action.closeActiveEditor",
        "workbench.action.openSettings",
        "workbench.action.openGlobalKeybindings",
        "workbench.action.openGlobalSettings",
        "workbench.action.openWorkspaceSettings",
        "workbench.action.reloadWindow",
      ]),
    ].filter((id) => !filterInternal || !id.startsWith("_"));
  const execute = api.commands.executeCommand;
  api.commands.executeCommand = async (id, ...args) => {
    if (workbenchCommands[id])
      return request("executeBuiltin", {
        command: workbenchCommands[id],
        args,
      });
    if (providerCommands[id]) {
      const method = providerCommands[id];
      if (method === "provideWorkspaceSymbols") {
        const query = typeof args[0] === "string" ? args[0] : "";
        const token = new api.CancellationTokenSource().token;
        const results = [];
        for (const entry of languageProviders.values()) {
          if (
            entry.method === "WorkspaceSymbol" &&
            typeof entry.provider?.provideWorkspaceSymbols === "function"
          ) {
            const symbols = await host.scope.run(entry.ext, () =>
              entry.provider.provideWorkspaceSymbols(query, token),
            );
            if (Array.isArray(symbols)) results.push(...symbols);
          }
        }
        return results;
      }
      const isCallOrTypeItem =
        method === "provideIncomingCalls" ||
        method === "provideOutgoingCalls" ||
        method === "provideSupertypes" ||
        method === "provideSubtypes";
      const doc =
        isCallOrTypeItem && args[0]?.uri
          ? await openDocument(args[0].uri)
          : await openDocument(args[0]);
      const isPos =
        method !== "provideDocumentFormattingEdits" &&
        method !== "provideDocumentSymbols" &&
        method !== "provideCodeActions" &&
        method !== "provideCodeLenses" &&
        method !== "provideDocumentLinks" &&
        method !== "provideInlayHints" &&
        method !== "provideFoldingRanges" &&
        method !== "provideDocumentColors" &&
        method !== "provideIncomingCalls" &&
        method !== "provideOutgoingCalls" &&
        method !== "provideSupertypes" &&
        method !== "provideSubtypes" &&
        method !== "provideDocumentRangeFormattingEdits";
      const isRange =
        method === "provideCodeActions" ||
        method === "provideDocumentRangeFormattingEdits" ||
        method === "provideInlayHints" ||
        method === "provideColorPresentations";
      const values = await runtime.methods.languageFeature({
        method,
        uri: doc?.uri
          ? doc.uri.toString()
          : args[0]?.uri?.toString?.() || String(args[0]),
        position: isPos ? args[1] : undefined,
        range: isRange ? args[1] : undefined,
        context:
          method === "provideDocumentFormattingEdits" ||
          method === "provideDocumentRangeFormattingEdits"
            ? args[2] || { tabSize: 2, insertSpaces: true }
            : method === "provideCompletionItems"
              ? { triggerKind: args[2] ? 1 : 0, triggerCharacter: args[2] }
              : method === "provideCodeActions"
                ? {
                    diagnostics: doc?.uri
                      ? api.languages.getDiagnostics(doc.uri)
                      : [],
                    only: args[2]
                      ? new api.CodeActionKind(String(args[2]))
                      : undefined,
                    triggerKind: 1,
                  }
                : method === "provideReferences"
                  ? args[2] || { includeDeclaration: true }
                  : method === "provideRenameEdits"
                    ? { newName: args[2] }
                    : isCallOrTypeItem
                      ? { item: args[0] }
                      : method === "provideColorPresentations"
                        ? { color: args[2] }
                        : args[2],
      });
      if (method === "provideCompletionItems")
        return {
          items: values.flatMap((value) =>
            Array.isArray(value) ? value : (value.items ?? []),
          ),
          isIncomplete: values.some((value) => value.isIncomplete),
        };
      if (method === "provideRenameEdits") return values[0] || null;
      return values.flat();
    }
    if (id === "setContext") {
      emit("context", { key: args[0], value: args[1] });
      return;
    }
    for (const extension of extensions.values()) {
      const containers = Object.values(
        extension.manifest.contributes?.viewsContainers || {},
      ).flat();
      const container = containers.find(
        (c) => id === "workbench.view.extension." + c.id,
      );
      if (container) {
        emit("focusContainer", { id: container.id, extension: extension.id });
        return;
      }
    }
    if (id.endsWith(".focus")) {
      const viewId = id.slice(0, -6);
      await host.activateEvent("onView:" + viewId);
      if (providers.has(viewId)) {
        await host.resolveView(viewId);
        emit("focusWebview", { id: viewId });
        return;
      }
    }
    if (id === "vscode.open" || id === "vscode.openWith") {
      const uri = typeof args[0] === "string" ? Uri.parse(args[0]) : args[0];
      if (/^https?$/.test(uri?.scheme)) return api.env.openExternal(uri);
      if (id === "vscode.openWith" && customEditors.has(args[1])) {
        const entry = customEditors.get(args[1]);
        return host.scope.run(entry.ext, async () => {
          const doc =
            (await entry.provider.openCustomDocument?.(
              uri,
              {},
              new api.CancellationTokenSource().token,
            )) || (await openDocument(uri));
          const panel = host.makeWebview(
            args[1] + ":" + ++serial,
            path.basename(uri.path),
            {},
            entry.ext,
            "panel",
            undefined,
            { viewType: args[1], resourceUri: uri.toString() },
          );
          await (
            entry.provider.resolveCustomEditor ||
            entry.provider.resolveCustomTextEditor
          ).call(
            entry.provider,
            doc,
            panel,
            new api.CancellationTokenSource().token,
          );
        });
      }
      if (
        id === "vscode.open" &&
        (notebookDocuments.has(uri.toString()) || notebookTypeFor(uri))
      )
        return api.window.showNotebookDocument(
          await openNotebook(uri),
          args[1],
        );
      return api.window.showTextDocument(uri, args[1]);
    }
    if (id === "vscode.diff") {
      const [left, right] = args
        .slice(0, 2)
        .map((value) =>
          typeof value === "string"
            ? /^\w[\w+.-]*:/.test(value) && !/^[a-z]:[\\/]/i.test(value)
              ? Uri.parse(value)
              : Uri.file(value)
            : value,
        );
      const typeFor = (uri) =>
        notebookDocuments.get(uri.toString())?.notebookType ??
        notebookTypeFor(uri);
      const notebookType = typeFor(left);
      if (notebookType && notebookType === typeFor(right)) {
        const toSide = (notebook) => {
          const { uri, cells } = notebookPreview(notebook);
          return {
            uri,
            text: cells
              .map(
                ({ kind, languageId, text }, index) =>
                  `Cell ${index + 1} · ${kind === 1 ? "Markdown" : languageId}\n${text}`,
              )
              .join("\n\n"),
          };
        };
        const [original, modified] = await Promise.all([
          openNotebook(left),
          openNotebook(right),
        ]);
        return request("diff", {
          original: toSide(original),
          modified: toSide(modified),
          notebookType,
          title: args[2],
          options: args[3],
        });
      }
      const [original, modified] = await Promise.all([
        openDocument(left),
        openDocument(right),
      ]);
      return request("diff", {
        original: { uri: original.uri.toString(), text: original.getText() },
        modified: { uri: modified.uri.toString(), text: modified.getText() },
        title: args[2],
        options: args[3],
      });
    }
    if (id === "vscode.executeQuickDiffProvider") {
      const uri = typeof args[0] === "string" ? Uri.parse(args[0]) : args[0];
      for (const ctrl of activeSourceControls.values()) {
        if (ctrl.quickDiffProvider?.provideOriginalResource) {
          try {
            const res = await ctrl.quickDiffProvider.provideOriginalResource(
              uri,
              new api.CancellationTokenSource().token,
            );
            if (res) return res;
          } catch {}
        }
      }
      for (const entry of quickDiffProviders.values()) {
        if (entry.provider?.provideOriginalResource) {
          try {
            const res = await entry.provider.provideOriginalResource(
              uri,
              new api.CancellationTokenSource().token,
            );
            if (res) return res;
          } catch {}
        }
      }
      return undefined;
    }
    if (
      id === "workbench.action.openGlobalKeybindings" ||
      id === "workbench.action.openSettings" ||
      id === "workbench.action.openGlobalSettings" ||
      id === "workbench.action.openWorkspaceSettings"
    )
      return request("openSettings", {
        query: args[0],
        category:
          id === "workbench.action.openGlobalKeybindings"
            ? "keyboard"
            : undefined,
        target:
          id === "workbench.action.openWorkspaceSettings"
            ? "workspace"
            : "global",
      });
    if (id === "workbench.action.files.save")
      return request("saveDocument", {
        uri: activeEditor?.document.uri.toString(),
      });
    if (id === "workbench.action.closeActiveEditor")
      return request("closeDocument", {
        uri: activeEditor?.document.uri.toString(),
      });
    return execute(id, ...args);
  };
  api.commands.registerTextEditorCommand = (id, fn, self) =>
    api.commands.registerCommand(id, (...args) => {
      if (!activeEditor) return;
      return activeEditor.edit((edit) =>
        fn.call(self, activeEditor, edit, ...args),
      );
    });
  api.languages = {
    match: matches,
    onDidChangeDiagnostics: event("diagnostics").event,
    getDiagnostics(uri) {
      if (uri)
        return [...diagnosticCollections.values()].flatMap(
          (c) => c.get(uri) || [],
        );
      const all = new Map();
      for (const c of diagnosticCollections.values())
        for (const [u, d] of c) {
          const key = u.toString();
          if (!all.has(key)) all.set(key, [u, []]);
          all.get(key)[1].push(...d);
        }
      return [...all.values()];
    },
    createDiagnosticCollection(name = "collection-" + ++serial) {
      const values = new Map(),
        key = own().id + ":" + name;
      const collection = {
        name,
        set(uri, diagnostics) {
          if (Array.isArray(uri)) {
            for (const [u, d] of uri) this.set(u, d);
            return;
          }
          if (diagnostics) values.set(uri.toString(), [uri, diagnostics]);
          else values.delete(uri.toString());
          emit("diagnostics", {
            collection: key,
            uri: uri.toString(),
            diagnostics: diagnostics || [],
          });
          event("diagnostics").fire({ uris: [uri] });
        },
        get: (uri) => values.get(uri.toString())?.[1],
        has: (uri) => values.has(uri.toString()),
        delete(uri) {
          this.set(uri, undefined);
        },
        clear() {
          for (const [uri] of values.values()) this.delete(uri);
        },
        dispose() {
          this.clear();
          diagnosticCollections.delete(key);
        },
        forEach(fn, self) {
          for (const [uri, d] of values.values()) fn.call(self, uri, d, this);
        },
        [Symbol.iterator]: () => values.values(),
      };
      diagnosticCollections.set(key, collection);
      return collection;
    },
    getLanguages: async () => [
      ...new Set(
        [...documents.values()]
          .map((d) => d.languageId)
          .concat(
            [...extensions.values()].flatMap((e) =>
              (e.manifest.contributes?.languages || []).map((l) => l.id),
            ),
          ),
      ),
    ],
    setTextDocumentLanguage: async (doc, languageId) => {
      doc.languageId = languageId;
      documentClosed.fire(doc);
      documentOpened.fire(doc);
      return doc;
    },
    createLanguageStatusItem(id, selector) {
      const key = own().id + ":lang-status:" + id;
      const item = {
        id,
        selector,
        severity: 0,
        text: "",
        detail: "",
        busy: false,
        command: undefined,
        accessibilityInformation: undefined,
        name: id,
        dispose() {
          emit("statusBar", { key, visible: false });
        },
      };
      return new Proxy(item, {
        set(target, property, value) {
          target[property] = value;
          emit("statusBar", {
            key,
            id: target.id,
            text: target.text,
            detail: target.detail,
            busy: target.busy,
            severity: target.severity,
            command: target.command,
            tooltip: target.detail || target.text,
            priority: 50,
            visible: Boolean(target.text || target.busy || target.detail),
          });
          return true;
        },
      });
    },
    setLanguageConfiguration(language, configuration) {
      const id = "lang-config-" + ++serial;
      emit("languageConfiguration", { id, language, configuration });
      return new Disposable(() => {
        emit("languageConfigurationRemoved", { id, language });
      });
    },
    match: (selector, document) => matches(selector, document),
  };
  for (const method of [
    "CompletionItem",
    "Hover",
    "Definition",
    "Declaration",
    "TypeDefinition",
    "Implementation",
    "Reference",
    "DocumentSymbol",
    "WorkspaceSymbol",
    "CodeActions",
    "CodeLens",
    "DocumentFormattingEdit",
    "DocumentRangeFormattingEdit",
    "DocumentHighlight",
    "DocumentLink",
    "FoldingRange",
    "SelectionRange",
    "Rename",
    "SignatureHelp",
    "InlineCompletionItem",
    "InlayHints",
    "DocumentSemanticTokens",
    "DocumentRangeSemanticTokens",
    "OnTypeFormattingEdit",
    "Color",
    "LinkedEditingRange",
    "CallHierarchy",
    "TypeHierarchy",
    "InlineValues",
    "DocumentDropEdit",
    "DocumentPasteEdit",
    "EvaluatableExpression",
  ]) {
    api.languages["register" + method + "Provider"] = (
      selector,
      provider,
      ...options
    ) => {
      if (provider === undefined) {
        provider = selector;
        selector = "*";
      }
      const id = "provider-" + ++serial;
      const ext = own();
      languageProviders.set(id, { method, selector, provider, options, ext });
      emit("languageProvider", { id, method, selector });
      const changeEmitter =
        provider?.onDidChangeCodeLenses ||
        provider?.onDidChangeWorkspaceSymbols ||
        provider?.onDidChangeInlayHints ||
        provider?.onDidChangeDocumentSemanticTokens ||
        provider?.onDidChangeDocumentRangeSemanticTokens ||
        provider?.onDidChangeInlineCompletions ||
        provider?.onDidChange;
      const subscription = changeEmitter?.call(
        provider,
        scoped(() => emit("languageProviderChanged", { id })),
      );
      return new Disposable(() => {
        subscription?.dispose?.();
        languageProviders.delete(id);
        emit("languageProviderRemoved", { id });
      });
    };
  }
  api.languages.registerCodeActionProvider =
    api.languages.registerCodeActionsProvider;
  api.languages.registerDocumentColorProvider =
    api.languages.registerColorProvider;
  api.languages.registerInlayHintProvider =
    api.languages.registerInlayHintsProvider;
  api.languages.registerInlineValueProvider =
    api.languages.registerInlineValuesProvider;
  api.languages.registerLinkedEditingRangesProvider =
    api.languages.registerLinkedEditingRangeProvider;
  api.languages.registerDocumentFormattingProvider =
    api.languages.registerDocumentFormattingEditProvider;
  api.languages.registerDocumentRangeFormattingProvider =
    api.languages.registerDocumentRangeFormattingEditProvider;
  api.languages.registerDocumentHighlightsProvider =
    api.languages.registerDocumentHighlightProvider;
  api.languages.registerFoldingRangesProvider =
    api.languages.registerFoldingRangeProvider;
  api.languages.registerSelectionRangesProvider =
    api.languages.registerSelectionRangeProvider;
  api.languages.registerCodeLensesProvider =
    api.languages.registerCodeLensProvider;
  api.languages.registerReferenceProviders =
    api.languages.registerReferenceProvider;
  api.languages.registerDefinitionProviders =
    api.languages.registerDefinitionProvider;
  api.languages.registerHoverProviders = api.languages.registerHoverProvider;
  api.languages.registerCompletionItemProviders =
    api.languages.registerCompletionItemProvider;
  api.languages.registerWorkspaceSymbolsProvider =
    api.languages.registerWorkspaceSymbolProvider;
  Object.assign(api.env, {
    appRoot: path.dirname(process.execPath),
    remoteName: undefined,
    isTelemetryEnabled: false,
    isNewAppInstall: false,
    machineId: crypto
      .createHash("sha256")
      .update(os.hostname() + host.storage())
      .digest("hex"),
    sessionId: crypto.randomUUID(),
    onDidChangeTelemetryEnabled: event("telemetry").event,
    clipboard: {
      readText: () => request("clipboardRead"),
      writeText: (text) => request("clipboardWrite", { text }),
    },
    openExternal: (uri) => request("openExternal", { uri: uri.toString(true) }),
    asExternalUri: async (uri) => uri,
    createTelemetryLogger(sender) {
      return {
        isUsageEnabled: false,
        isErrorsEnabled: false,
        onDidChangeEnableStates: event("telemetry").event,
        logUsage() {},
        logError() {},
        dispose() {
          sender.flush?.();
        },
      };
    },
  });
  let envLogLevel = 3;
  const onDidChangeEnvLogLevelEmitter = event("env.logLevel");
  Object.defineProperty(api.env, "logLevel", {
    get: () => envLogLevel,
    set: (level) => {
      const num = Number(level);
      if (!Number.isNaN(num) && envLogLevel !== num) {
        envLogLevel = num;
        onDidChangeEnvLogLevelEmitter.fire(num);
      }
    },
    configurable: true,
    enumerable: true,
  });
  api.env.onDidChangeLogLevel = onDidChangeEnvLogLevelEmitter.event;

  const debugConfigurationProviders = new Map();
  const debugAdapterDescriptorFactories = new Map();
  const debugAdapterTrackerFactories = new Map();
  const activeDebugSessions = new Map();
  let debugSessionSerial = 0;
  const onDidChangeActiveDebugSessionEmitter = event("debug.activeSession");
  const onDidStartDebugSessionEmitter = event("debug.startSession");
  const onDidTerminateDebugSessionEmitter = event("debug.terminateSession");
  const onDidReceiveDebugSessionCustomEventEmitter = event("debug.customEvent");
  const onDidChangeBreakpointsEmitter = event("debug.breakpoints");
  const breakpointsList = [];
  let currentActiveDebugSession = undefined;

  api.debug = {
    get activeDebugSession() {
      return currentActiveDebugSession;
    },
    get activeDebugConsole() {
      return {
        append(value) {
          emit("output", { name: "Debug Console", text: String(value) });
        },
        appendLine(value) {
          emit("output", { name: "Debug Console", text: String(value) });
        },
      };
    },
    get breakpoints() {
      return breakpointsList;
    },
    activeStackItem: undefined,
    onDidChangeActiveStackItem: event("debug.activeStackItem").event,
    onDidChangeActiveDebugSession: onDidChangeActiveDebugSessionEmitter.event,
    onDidStartDebugSession: onDidStartDebugSessionEmitter.event,
    onDidTerminateDebugSession: onDidTerminateDebugSessionEmitter.event,
    onDidReceiveDebugSessionCustomEvent:
      onDidReceiveDebugSessionCustomEventEmitter.event,
    onDidChangeBreakpoints: onDidChangeBreakpointsEmitter.event,
    registerDebugConfigurationProvider(debugType, provider, triggerKind) {
      const key = `${debugType}:${triggerKind || 1}`;
      debugConfigurationProviders.set(key, provider);
      return new Disposable(() => debugConfigurationProviders.delete(key));
    },
    registerDebugAdapterDescriptorFactory(debugType, factory) {
      debugAdapterDescriptorFactories.set(debugType, factory);
      return new Disposable(() =>
        debugAdapterDescriptorFactories.delete(debugType),
      );
    },
    registerDebugAdapterTrackerFactory(debugType, factory) {
      debugAdapterTrackerFactories.set(debugType, factory);
      return new Disposable(() =>
        debugAdapterTrackerFactories.delete(debugType),
      );
    },
    async startDebugging(folder, nameOrConfiguration, parentSessionOrOptions) {
      let config =
        typeof nameOrConfiguration === "string"
          ? { name: nameOrConfiguration, type: "node", request: "launch" }
          : { ...(nameOrConfiguration || {}) };
      if (!config.name) config.name = "Debug";
      if (!config.type) config.type = "node";
      if (!config.request) config.request = "launch";

      const provKey = `${config.type}:1`;
      const provider =
        debugConfigurationProviders.get(provKey) ||
        debugConfigurationProviders.get(`${config.type}:2`);
      if (provider?.resolveDebugConfiguration) {
        try {
          const resolved = await provider.resolveDebugConfiguration(
            folder,
            config,
            new api.CancellationTokenSource().token,
          );
          if (resolved === null) return false;
          if (resolved) config = resolved;
        } catch {}
      }
      if (provider?.resolveDebugConfigurationWithSubstitutedVariables) {
        try {
          const substituted =
            await provider.resolveDebugConfigurationWithSubstitutedVariables(
              folder,
              config,
              new api.CancellationTokenSource().token,
            );
          if (substituted === null) return false;
          if (substituted) config = substituted;
        } catch {}
      }

      const sessionId = "debug-session-" + ++debugSessionSerial;
      const session = new api.DebugSession(
        sessionId,
        config.type,
        config.name,
        config,
        folder,
      );
      if (parentSessionOrOptions) {
        session.parentSession =
          parentSessionOrOptions instanceof api.DebugSession
            ? parentSessionOrOptions
            : parentSessionOrOptions.parentSession;
        if (parentSessionOrOptions.consoleMode !== undefined) {
          session.configuration.consoleMode =
            parentSessionOrOptions.consoleMode;
        }
      }
      const trackerFactory =
        debugAdapterTrackerFactories.get(config.type) ||
        debugAdapterTrackerFactories.get("*");
      let tracker;
      try {
        tracker = trackerFactory?.createDebugAdapterTracker?.(session);
        tracker?.onWillStartSession?.();
      } catch {}
      session._tracker = tracker;

      session.customRequest = async (command, args) => {
        try {
          tracker?.onWillReceiveMessage?.({
            type: "request",
            command,
            arguments: args,
          });
        } catch {}
        emit("debugCustomRequest", { sessionId, command, args });
        onDidReceiveDebugSessionCustomEventEmitter.fire({
          session,
          event: command,
          body: args,
        });
        try {
          tracker?.onDidSendMessage?.({
            type: "response",
            command,
            body: undefined,
            success: true,
          });
        } catch {}
        return undefined;
      };
      session.getDebugProtocolBreakpoint = async (breakpoint) => {
        if (!breakpoint) return undefined;
        return new api.DebugProtocolBreakpoint(true, breakpoint.id, undefined);
      };

      activeDebugSessions.set(sessionId, session);
      currentActiveDebugSession = session;

      emit("startDebugging", {
        sessionId,
        folder: folder?.uri?.toString(),
        nameOrConfiguration: config,
      });

      onDidStartDebugSessionEmitter.fire(session);
      onDidChangeActiveDebugSessionEmitter.fire(session);
      return true;
    },
    async stopDebugging(session) {
      const target = session || currentActiveDebugSession;
      if (target) {
        try {
          target._tracker?.onWillStopSession?.();
          target._tracker?.onExit?.(0, undefined);
        } catch {}
        activeDebugSessions.delete(target.id);
        if (currentActiveDebugSession?.id === target.id) {
          currentActiveDebugSession =
            activeDebugSessions.values().next().value || undefined;
          onDidChangeActiveDebugSessionEmitter.fire(currentActiveDebugSession);
        }
        emit("stopDebugging", { session: target.id });
        onDidTerminateDebugSessionEmitter.fire(target);
      }
    },
    addBreakpoints(bps) {
      breakpointsList.push(...bps);
      onDidChangeBreakpointsEmitter.fire({
        added: bps,
        removed: [],
        changed: [],
      });
    },
    removeBreakpoints(bps) {
      for (const bp of bps) {
        const idx = breakpointsList.indexOf(bp);
        if (idx >= 0) breakpointsList.splice(idx, 1);
      }
      onDidChangeBreakpointsEmitter.fire({
        added: [],
        removed: bps,
        changed: [],
      });
    },
    asDebugSourceUri(source) {
      return Uri.file(source.path || source.name);
    },
  };

  const taskProviders = new Map();
  const activeTaskExecutions = [];
  const onDidStartTaskEmitter = event("tasks.start");
  const onDidEndTaskEmitter = event("tasks.end");
  const onDidStartTaskProcessEmitter = event("tasks.processStart");
  const onDidEndTaskProcessEmitter = event("tasks.processEnd");

  api.tasks = {
    registerTaskProvider(type, provider) {
      taskProviders.set(type, provider);
      return new Disposable(() => taskProviders.delete(type));
    },
    async fetchTasks(filter) {
      const results = [];
      for (const [type, provider] of taskProviders.entries()) {
        if (!filter?.type || filter.type === type) {
          try {
            const tasks = await provider.provideTasks(
              new api.CancellationTokenSource().token,
            );
            if (tasks) results.push(...tasks);
          } catch {}
        }
      }
      return results;
    },
    async executeTask(task) {
      let isTerminated = false;
      const execution = new api.TaskExecution(task, () => {
        if (isTerminated) return;
        isTerminated = true;
        const idx = activeTaskExecutions.indexOf(execution);
        if (idx >= 0) activeTaskExecutions.splice(idx, 1);
        onDidEndTaskProcessEmitter.fire({ execution, exitCode: 0 });
        onDidEndTaskEmitter.fire({ execution });
      });
      activeTaskExecutions.push(execution);
      onDidStartTaskEmitter.fire({ execution });
      onDidStartTaskProcessEmitter.fire({
        execution,
        processId: 1000 + activeTaskExecutions.length,
      });
      if (
        task.execution instanceof api.CustomExecution &&
        typeof task.execution.callback === "function"
      ) {
        try {
          const pty = await task.execution.callback(task.definition);
          if (pty && typeof pty.onDidClose === "function") {
            pty.onDidClose(() => {
              execution.terminate();
            });
          }
        } catch {}
      }
      return execution;
    },
    get taskExecutions() {
      return [...activeTaskExecutions];
    },
    inCustomExecution: () => false,
    onDidStartTask: onDidStartTaskEmitter.event,
    onDidEndTask: onDidEndTaskEmitter.event,
    onDidStartTaskProcess: onDidStartTaskProcessEmitter.event,
    onDidEndTaskProcess: onDidEndTaskProcessEmitter.event,
  };

  api.scm = {
    inputBox: {
      value: "",
      placeholder: "",
      visible: true,
      enabled: true,
      onDidChange: event("scm.input.root").event,
    },
    registerQuickDiffProvider(selector, provider, label, rootUri) {
      const id = "quickdiff-" + ++serial;
      quickDiffProviders.set(id, { selector, provider, label, rootUri });
      return new Disposable(() => quickDiffProviders.delete(id));
    },
    createSourceControl(id, label, rootUri) {
      const onDidChangeInputEmitter = event("scm.input." + id);
      let inputValue = "";
      const control = {
        id,
        label,
        rootUri,
        inputBox: {
          get value() {
            return inputValue;
          },
          set value(v) {
            inputValue = String(v ?? "");
            onDidChangeInputEmitter.fire(inputValue);
          },
          placeholder: "",
          visible: true,
          enabled: true,
          onDidChange: onDidChangeInputEmitter.event,
          validateInput() {},
        },
        count: 0,
        quickDiffProvider: undefined,
        commitTemplate: "",
        acceptInputCommand: undefined,
        statusBarCommands: [],
        selected: false,
        createResourceGroup(groupId, groupLabel) {
          const group = new api.SourceControlResourceGroup(groupId, groupLabel);
          return group;
        },
        dispose() {
          activeSourceControls.delete(id);
        },
      };
      activeSourceControls.set(id, control);
      return control;
    },
  };

  const activeCommentControllers = new Set();
  api.comments = {
    createCommentController(id, label) {
      const threads = new Set();
      const controller = {
        id,
        label,
        commentingRangeProvider: undefined,
        reactionHandler: undefined,
        options: {},
        createCommentThread(uri, range, comments) {
          let currentComments = comments ? [...comments] : [];
          const thread = {
            uri,
            range,
            get comments() {
              return currentComments;
            },
            set comments(val) {
              currentComments = Array.isArray(val) ? [...val] : [];
            },
            collapsibleState: 0,
            canReply: true,
            label: undefined,
            contextValue: undefined,
            state: 0,
            isTemplate: false,
            dispose() {
              threads.delete(thread);
            },
          };
          threads.add(thread);
          return thread;
        },
        dispose() {
          for (const thread of [...threads]) {
            thread.dispose();
          }
          threads.clear();
          activeCommentControllers.delete(controller);
        },
      };
      activeCommentControllers.add(controller);
      return controller;
    },
  };

  function createTestItemCollection(parentItem) {
    const items = new Map();
    const collection = {
      get size() {
        return items.size;
      },
      add(item) {
        if (!item || !item.id) return;
        if (item.parent && item.parent !== parentItem && item.parent.children) {
          item.parent.children.delete(item.id);
        }
        item.parent = parentItem;
        items.set(item.id, item);
      },
      delete(itemId) {
        const existing = items.get(itemId);
        if (existing) {
          existing.parent = undefined;
          items.delete(itemId);
        }
      },
      get(itemId) {
        return items.get(itemId);
      },
      replace(newItems) {
        items.forEach((item) => {
          item.parent = undefined;
        });
        items.clear();
        for (const item of newItems) {
          collection.add(item);
        }
      },
      forEach(fn, thisArg) {
        items.forEach((item) => {
          fn.call(thisArg, item, collection);
        });
      },
      [Symbol.iterator]: function* () {
        for (const entry of items.entries()) {
          yield entry;
        }
      },
    };
    return collection;
  }

  api.tests = {
    createTestController(id, label) {
      function createItem(itemId, itemLabel, uri) {
        const item = {
          id: itemId,
          label: itemLabel,
          uri,
          parent: undefined,
          range: undefined,
          description: undefined,
          sortText: undefined,
          busy: false,
          error: undefined,
          tags: [],
          canResolveChildren: false,
        };
        item.children = createTestItemCollection(item);
        return item;
      }

      const rootItems = createTestItemCollection(undefined);
      const controller = {
        id,
        label,
        items: rootItems,
        createTestItem(itemId, itemLabel, uri) {
          return createItem(itemId, itemLabel, uri);
        },
        createRunProfile(
          profileLabel,
          kind,
          runHandler,
          isDefault,
          tag,
          supportsContinuousRun,
        ) {
          return new api.TestRunProfile(
            profileLabel,
            kind,
            runHandler,
            isDefault,
            tag,
            supportsContinuousRun,
          );
        },
        createTestRun(request, name, persist) {
          const onDidDisposeEmitter = new api.EventEmitter();
          let ended = false;
          return {
            name,
            token: new api.CancellationTokenSource().token,
            isPersisted: !!persist,
            enqueued(test) {},
            started(test) {},
            skipped(test) {},
            failed(test, message, duration) {},
            errored(test, message, duration) {},
            passed(test, duration) {},
            appendOutput(output, location, test) {
              emit("output", { name: "Test Output", text: String(output) });
            },
            addCoverage(fileCoverage) {
              emit("testCoverage", {
                runName: name,
                uri: fileCoverage?.uri?.toString(),
              });
            },
            end() {
              if (ended) return;
              ended = true;
              onDidDisposeEmitter.fire();
            },
            onDidDispose: onDidDisposeEmitter.event,
          };
        },
        resolveHandler: undefined,
        refreshHandler: undefined,
        dispose() {
          rootItems.replace([]);
        },
      };
      return controller;
    },
  };

  const authProviders = new Map();
  const onDidChangeSessionsEmitter = event("authentication.sessions");

  api.authentication = {
    async getSession(providerId, scopes, options = {}) {
      const provider = authProviders.get(providerId);
      if (!provider) return undefined;
      try {
        if (
          options?.forceNewSession &&
          typeof provider.createSession === "function"
        ) {
          const newSession = await provider.createSession(scopes);
          if (newSession) {
            onDidChangeSessionsEmitter.fire({
              provider: { id: providerId },
              added: [newSession],
              removed: [],
              changed: [],
            });
            return newSession;
          }
        }
        let sessions = await provider.getSessions(scopes);
        if (
          (!sessions || sessions.length === 0) &&
          options?.createIfNone &&
          typeof provider.createSession === "function"
        ) {
          const newSession = await provider.createSession(scopes);
          if (newSession) {
            onDidChangeSessionsEmitter.fire({
              provider: { id: providerId },
              added: [newSession],
              removed: [],
              changed: [],
            });
            return newSession;
          }
        }
        return sessions?.[0];
      } catch {
        return undefined;
      }
    },
    async getAccounts(providerId) {
      const provider = authProviders.get(providerId);
      if (!provider) return [];
      try {
        const sessions = await provider.getSessions([]);
        return sessions?.map((s) => s.account) || [];
      } catch {
        return [];
      }
    },
    registerAuthenticationProvider(id, label, provider) {
      authProviders.set(id, provider);
      onDidChangeSessionsEmitter.fire({
        provider: { id, label },
        added: [],
        removed: [],
        changed: [],
      });
      return new Disposable(() => authProviders.delete(id));
    },
    onDidChangeSessions: onDidChangeSessionsEmitter.event,
  };

  api.l10n = {
    t: (value, ...args) => {
      if (value === null || value === undefined) return "";
      const message =
        typeof value === "string" ? value : String(value.message ?? "");
      if (
        args.length === 1 &&
        typeof args[0] === "object" &&
        args[0] !== null &&
        !Array.isArray(args[0])
      ) {
        const obj = args[0];
        return message.replace(/\{(\w+)\}/g, (match, key) =>
          key in obj ? String(obj[key]) : match,
        );
      }
      return message.replace(/\{(\d+)\}/g, (match, idx) =>
        idx in args ? String(args[idx]) : match,
      );
    },
    bundleUri: undefined,
    uri: undefined,
  };

  const chatParticipants = new Map();
  const chatModelProviders = new Map();
  const chatVariableResolvers = new Map();
  const chatSessionItemProviders = new Map();
  const chatResponseProviders = new Map();

  class LanguageModelChat {
    constructor(id, vendor, family, version, maxInputTokens) {
      this.id = id;
      this.vendor = vendor;
      this.family = family;
      this.version = version;
      this.name = family || id;
      this.maxInputTokens = maxInputTokens || 128000;
    }
    async countTokens(text) {
      return Math.ceil(String(text).length / 4);
    }
    async sendRequest(messages, options = {}, token) {
      const chunks = [""];
      const textStream = (async function* () {
        for (const chunk of chunks) yield chunk;
      })();
      return new api.LanguageModelChatResponse(textStream);
    }
  }

  api.lm = {
    isModelProxyAvailable: false,
    onDidChangeModelProxyAvailability: event("modelProxy").event,
    async selectChatModels(selector = {}) {
      const defaultModels = [
        new LanguageModelChat(
          "copilot-gpt-4o",
          "copilot",
          "gpt-4o",
          "1.0.0",
          128000,
        ),
        new LanguageModelChat(
          "claude-3-7-sonnet",
          "anthropic",
          "claude-3-7-sonnet",
          "1.0.0",
          200000,
        ),
        new LanguageModelChat(
          "gemini-2.0-flash",
          "google",
          "gemini-2.0-flash",
          "1.0.0",
          1048576,
        ),
      ];
      return defaultModels.filter((m) => {
        if (selector.vendor && m.vendor !== selector.vendor) return false;
        if (selector.family && m.family !== selector.family) return false;
        if (selector.id && m.id !== selector.id) return false;
        return true;
      });
    },
    registerChatModelProvider(id, provider) {
      chatModelProviders.set(id, { provider, ext: own() });
      return new Disposable(() => chatModelProviders.delete(id));
    },
  };

  api.chat = {
    createChatParticipant(id, handler) {
      const participant = {
        id,
        name: id,
        fullName: id,
        iconPath: undefined,
        description: "",
        isSticky: true,
        followupProvider: undefined,
        onDidReceiveFeedback: event("chat.feedback." + id).event,
        dispose() {
          chatParticipants.delete(id);
        },
      };
      chatParticipants.set(id, { participant, handler, ext: own() });
      return participant;
    },
    registerChatVariableResolver(id, name, description, resolver) {
      chatVariableResolvers.set(id, {
        name,
        description,
        resolver,
        ext: own(),
      });
      return new Disposable(() => chatVariableResolvers.delete(id));
    },
    registerChatFollowupProvider(id, provider) {
      return new Disposable();
    },
    registerChatSessionItemProvider(id, provider) {
      chatSessionItemProviders.set(id, { provider, ext: own() });
      return new Disposable(() => chatSessionItemProviders.delete(id));
    },
    registerChatResponseProvider(id, provider) {
      chatResponseProviders.set(id, { provider, ext: own() });
      return new Disposable(() => chatResponseProviders.delete(id));
    },
  };

  api.interactive = {
    registerInteractiveEditorSessionProvider(provider) {
      return new Disposable();
    },
  };
  const notebookControllers = new Map();
  const notebookExecutions = new WeakMap();
  const dispatchingNotebookCells = new WeakSet();
  const onDidChangeNotebookCellExecutionStateEmitter = event(
    "notebookCellExecution",
  );
  api.notebooks = {
    createNotebookController(id, notebookType, label, handler) {
      const owner = own();
      const key = owner.id + ":" + id;
      let executeHandler = handler;
      const controller = {
        id,
        notebookType,
        label,
        get executeHandler() {
          return executeHandler;
        },
        set executeHandler(value) {
          executeHandler = value;
          publishNotebookControllers(notebookType);
        },
        description: "",
        detail: "",
        interruptHandler: undefined,
        supportedLanguages: [],
        supportsExecutionOrder: false,
        onDidChangeSelectedNotebooks: new api.EventEmitter().event,
        affinities: new Map(),
        updateNotebookAffinity(notebook, affinity) {
          controller.affinities.set(notebook, affinity);
        },
        createNotebookCellExecution(cell) {
          if (notebookExecutions.has(cell))
            throw new Error("The notebook cell already has an execution.");
          let executionOrder;
          let startTime;
          let ended = false;
          const tokenSource = new api.CancellationTokenSource();
          const list = (value) => (Array.isArray(value) ? value : [value]);
          const updateOutputs = (target, outputs) => {
            if (
              ended ||
              target?.notebook !== cell.notebook ||
              target?.notebook?.isClosed ||
              target?.document?.isClosed
            )
              return;
            target.outputs = outputs;
            const options = notebookSerializers.get(
              target.notebook?.notebookType,
            )?.options;
            notebookCellChanged(
              target,
              { outputs },
              !options?.transientOutputs,
            );
            publishNotebookCell(target);
          };
          const updateItems = (items, output, append) => {
            if (ended) return;
            const target = (cell.notebook?.getCells() ?? [cell]).find(
              (candidate) => candidate.outputs?.includes(output),
            );
            if (!target) return;
            output.items = append
              ? [...output.items, ...list(items)]
              : list(items);
            updateOutputs(target, [...target.outputs]);
          };
          const execution = {
            get executionOrder() {
              return executionOrder;
            },
            set executionOrder(val) {
              executionOrder = val;
            },
            token: tokenSource.token,
            cell,
            start(time) {
              if (ended) return;
              startTime = time;
              onDidChangeNotebookCellExecutionStateEmitter.fire({
                cell,
                state: 3, // Executing
              });
            },
            end(success, endTime) {
              if (ended) return;
              ended = true;
              notebookExecutions.delete(cell);
              tokenSource.dispose();
              cell.executionSummary = new api.NotebookCellExecutionSummary(
                executionOrder,
                success,
                startTime !== undefined && endTime !== undefined
                  ? { startTime, endTime }
                  : undefined,
              );
              notebookCellChanged(
                cell,
                { executionSummary: cell.executionSummary },
                false,
              );
              publishNotebookCell(cell);
              onDidChangeNotebookCellExecutionStateEmitter.fire({
                cell,
                state: 1, // Idle
              });
            },
            async clearOutput(target = cell) {
              updateOutputs(target, []);
            },
            async replaceOutput(outputs, target = cell) {
              updateOutputs(target, list(outputs));
            },
            async appendOutput(outputs, target = cell) {
              updateOutputs(target, [
                ...(target.outputs ?? []),
                ...list(outputs),
              ]);
            },
            async replaceOutputItems(items, output) {
              updateItems(items, output, false);
            },
            async appendOutputItems(items, output) {
              updateItems(items, output, true);
            },
          };
          notebookExecutions.set(cell, {
            execution,
            cancel: () => tokenSource.cancel(),
          });
          publishNotebookCell(cell);
          return execution;
        },
        dispose() {
          if (notebookControllers.get(key)?.controller !== controller) return;
          notebookControllers.delete(key);
          controller.affinities.clear();
          publishNotebookControllers(notebookType);
        },
      };
      notebookControllers.set(key, { controller, owner });
      publishNotebookControllers(notebookType);
      return controller;
    },
    registerNotebookCellStatusBarItemProvider(notebookType, provider) {
      return new Disposable();
    },
    onDidChangeNotebookCellStatusBarItems: event("notebooks").event,
    onDidChangeNotebookCellExecutionState:
      onDidChangeNotebookCellExecutionStateEmitter.event,
  };
  api.extensions.onDidChange = event("extensions").event;
  const runtime = {
    request,
    secrets(ext) {
      const changed = new EventEmitter();
      const call = (method, key, value) =>
        host.scope.run(ext, () => request(method, { key, value }));
      return {
        onDidChange: changed.event,
        get: async (key) => (await call("secretGet", key)) ?? undefined,
        store: async (key, value) => {
          if (typeof value !== "string")
            throw new TypeError("Secret must be a string");
          await call("secretStore", key, value);
          changed.fire({ key });
        },
        delete: async (key) => {
          await call("secretDelete", key);
          changed.fire({ key });
        },
      };
    },
    updateDocument,
    environment(ext) {
      const file = path.join(host.storage(), ext.id, "environment.json");
      let initial = [];
      try {
        initial = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {}
      const values = new Map(initial);
      const persist = () => {
        if (collection.persistent) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify([...values]));
        } else fs.rmSync(file, { force: true });
      };
      const collection = {
        persistent: true,
        description: undefined,
        get: (key) => values.get(key),
        getScoped: () => collection,
        replace: (key, value) => {
          values.set(key, { value, type: 1 });
          persist();
        },
        append: (key, value) => {
          values.set(key, { value, type: 2 });
          persist();
        },
        prepend: (key, value) => {
          values.set(key, { value, type: 3 });
          persist();
        },
        delete: (key) => {
          values.delete(key);
          persist();
        },
        clear: () => {
          values.clear();
          persist();
        },
        forEach: (fn, self) =>
          values.forEach((value, key) => fn.call(self, key, value, collection)),
        [Symbol.iterator]: () => values.entries(),
      };
      environments.set(ext.id, collection);
      return collection;
    },
    methods: {
      quickInputEvent: (message) => quickInput.dispatch(message),
      cancelProgress({ id }) {
        const task = progressTasks.get(id);
        if (!task?.cancellable) return false;
        task.source.cancel();
        return true;
      },
      async readDocument({ uri }) {
        const doc = await openDocument(Uri.parse(uri));
        return {
          text: doc.getText(),
          languageId: doc.languageId,
          readOnly: readOnlyDocument(doc.uri),
        };
      },
      async saveVirtualDocument({ uri, text }) {
        const parsed = Uri.parse(uri);
        await api.workspace.fs.writeFile(parsed, Buffer.from(text));
        const doc = documents.get(parsed.toString());
        if (doc)
          updateDocument(
            { uri, text, isDirty: false, languageId: doc.languageId },
            "save",
          );
        return true;
      },
      workspaceFileChanges({ created = [], renamed = [], deleted = [] }) {
        if (created.length)
          event("workspace.onDidCreateFiles").fire({
            files: created.map((uri) => Uri.parse(uri)),
          });
        if (renamed.length)
          event("workspace.onDidRenameFiles").fire({
            files: renamed.map(({ oldUri, newUri }) => ({
              oldUri: Uri.parse(oldUri),
              newUri: Uri.parse(newUri),
            })),
          });
        if (deleted.length)
          event("workspace.onDidDeleteFiles").fire({
            files: deleted.map((uri) => Uri.parse(uri)),
          });
      },
      async fileOperations({
        files = [],
        reportApplied = false,
        relocate = false,
        expectedChanges,
        historyId,
        openTabs,
        restoration,
      }) {
        const restored = workspaceRestorations.get(restoration);
        if (
          restoration &&
          (!restored ||
            files.length !== 1 ||
            files[0].kind !== "create" ||
            Uri.revive(files[0].uri).toString() !== restored.from.toString())
        )
          throw new Error("The document restoration is no longer available.");
        if (relocate && (files.length !== 1 || files[0].kind === "create"))
          throw new Error("Expected one rename or delete operation.");
        const changes = relocate ? liveResourceChanges(files[0]) : [];
        if (
          relocate &&
          expectedChanges &&
          (changes.length !== expectedChanges.length ||
            changes.some(
              ({ from, to }) =>
                !expectedChanges.some(
                  (change) => change.from === from && change.to === to,
                ),
            ))
        )
          throw new Error("Open resources changed before the file operation.");
        const notebooks = changes.flatMap(({ from }) => {
          const notebook = notebookDocuments.get(from);
          return notebook ? [notebookState.get(notebook)] : [];
        });
        if (
          notebooks.some(
            (state) => state.workspaceEdit || state.relocating || state.saving,
          )
        )
          throw new Error("A notebook operation is already in progress.");
        for (const state of notebooks) state.relocating = true;
        try {
          const applied = [];
          const journal = workspaceJournals.get(historyId);
          const record = (operation, step) => {
            if (step) journal.steps.push(step);
            if (!reportApplied) return;
            if (operation.kind !== "delete") {
              const destination =
                operation.kind === "rename" ? operation.newUri : operation.uri;
              for (const from of relocatedResources.keys())
                if (
                  fileOperationTouches(
                    { kind: "create", uri: destination },
                    Uri.parse(from),
                  )
                )
                  relocatedResources.delete(from);
            }
            relocateLiveResources(changes);
            const destinations = new Set(changes.map(({ to }) => to));
            for (const [key, document] of documents) {
              if (
                destinations.has(key) ||
                !fileOperationTouches(operation, document.uri)
              )
                continue;
              documents.delete(key);
              editorModels.delete(key);
              document.isClosed = true;
              documentClosed.fire(document);
            }
            applied.push(operation);
          };
          for (const op of files) {
            const step = await captureFileHistory(journal, op, openTabs);
            const revive = (u) => Uri.revive(u);
            if (op.kind === "create") {
              const u = revive(op.uri);
              const overwrite = op.options?.overwrite === true;
              try {
                await api.workspace.fs.writeFile(
                  u,
                  Buffer.from(restored?.before ?? op.contents ?? "", "base64"),
                  {
                    overwrite,
                    mode: restored?.mode ?? op.mode,
                  },
                );
              } catch (error) {
                if (
                  !overwrite &&
                  op.options?.ignoreIfExists &&
                  error.code === "FileExists"
                )
                  continue;
                throw error;
              }
              record(op, step);
              if (restored) restoreLiveDocument(restored);
              event("workspace.onDidCreateFiles").fire({ files: [u] });
            } else if (op.kind === "delete") {
              const u = revive(op.uri);
              try {
                await api.workspace.fs.delete(u, op.options);
              } catch (error) {
                if (
                  op.options?.ignoreIfNotExists &&
                  error.code === "FileNotFound"
                )
                  continue;
                throw error;
              }
              record(op, step);
              event("workspace.onDidDeleteFiles").fire({ files: [u] });
            } else if (op.kind === "rename") {
              const oldUri = revive(op.oldUri),
                newUri = revive(op.newUri);
              try {
                await api.workspace.fs.rename(oldUri, newUri, op.options);
              } catch (error) {
                if (
                  !op.options?.overwrite &&
                  op.options?.ignoreIfExists &&
                  error.code === "FileExists"
                )
                  continue;
                throw error;
              }
              record(op, step);
              event("workspace.onDidRenameFiles").fire({
                files: [{ oldUri, newUri }],
              });
            }
          }
          return reportApplied ? applied : true;
        } finally {
          for (const state of notebooks) state.relocating = false;
        }
      },
      workbenchResponse({ id, result, error }) {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        entry.cancel?.dispose();
        if (error) entry.reject(new Error(error));
        else entry.resolve(result);
      },
      workspaceEditHistory({ direction, uri, activeText }) {
        if (direction !== "undo" && direction !== "redo") return false;
        return replayWorkspaceEdit(direction, uri, activeText);
      },
      editorState({
        documents: values = [],
        webviewTabs = [],
        notebookTabs = [],
        diffTab,
        activeTabKey,
        activeUri,
        selections,
        themeKind,
        focused: focus,
      }) {
        if (relocatedResources.size) {
          const reported = new Set(
            [...values, ...notebookTabs].map(({ uri }) => documentKey(uri)),
          );
          const resolve = (uri) => {
            const key = documentKey(uri);
            return relocatedResources.has(key)
              ? relocatedResources.get(key)
              : uri;
          };
          const rebase = (entries) =>
            entries.flatMap((entry) => {
              const uri = resolve(entry.uri);
              return uri ? [{ ...entry, uri }] : [];
            });
          values = rebase(values);
          notebookTabs = rebase(notebookTabs);
          if (activeUri) {
            const previous = activeUri;
            activeUri = resolve(activeUri);
            if (activeTabKey === previous) activeTabKey = activeUri;
          }
          for (const from of relocatedResources.keys())
            if (!reported.has(from)) relocatedResources.delete(from);
        }
        const old = activeEditor;
        const snapshots = values.map((value) => ({
          value,
          doc: updateDocument(value, value.reason),
        }));
        const open = new Set(snapshots.map(({ doc }) => doc.uri.toString()));
        const activeKey = activeUri ? documentKey(activeUri) : undefined;
        for (const [uri, doc] of documents)
          if (managedUris.has(uri) && !open.has(uri)) {
            doc.isClosed = true;
            documents.delete(uri);
            editorModels.delete(uri);
            documentClosed.fire(doc);
          }
        managedUris = open;
        const previous = editors;
        const previousEditorState = new Map(
          previous.map((editor) => [
            editor,
            {
              options: editor.options,
              viewColumn: editor.viewColumn,
              visibleRanges: editor.visibleRanges,
            },
          ]),
        );
        const editorSnapshots = snapshots
          .filter(({ value }) => value.visible !== false)
          .map(({ doc, value }) => ({
            value,
            editor: makeEditor(doc, {
              ...value,
              selections:
                value.selections ??
                (doc.uri.toString() === activeKey ? selections : undefined),
            }),
          }));
        editors = editorSnapshots.map(({ editor }) => editor);
        activeEditor = editors.find(
          (e) => e.document.uri.toString() === activeKey,
        );
        const tabSnapshots = [
          ...snapshots.map(({ doc, value }, index) => ({
            key: doc.uri.toString(),
            label: path.basename(doc.fileName),
            isDirty: doc.isDirty,
            visible: value.visible !== false,
            column: value.tabColumn,
            order: value.tabOrder ?? index,
            input: () => new api.TabInputText(doc.uri),
          })),
          ...webviewTabs.map((tab) => ({
            ...tab,
            isDirty: false,
            input: () =>
              tab.resourceUri
                ? new api.TabInputCustom(
                    Uri.parse(tab.resourceUri),
                    tab.viewType,
                  )
                : new api.TabInputWebview(tab.viewType),
          })),
          ...notebookTabs.map((tab) => ({
            ...tab,
            inputUri: tab.uri,
            isDirty: notebookDocuments.get(tab.uri)?.isDirty ?? false,
            input: () =>
              new api.TabInputNotebook(Uri.parse(tab.uri), tab.notebookType),
          })),
          ...(diffTab
            ? [
                {
                  ...diffTab,
                  isDirty: false,
                  input: () => {
                    const original = Uri.parse(diffTab.original);
                    const modified = Uri.parse(diffTab.modified);
                    return diffTab.notebookType
                      ? new api.TabInputNotebookDiff(
                          original,
                          modified,
                          diffTab.notebookType,
                        )
                      : new api.TabInputTextDiff(original, modified);
                  },
                },
              ]
            : []),
        ].sort((a, b) => a.order - b.order);
        syncNotebookEditors(notebookTabs, activeTabKey, diffTab);
        updateTabs(tabSnapshots, activeTabKey ?? activeKey);
        if (old !== activeEditor)
          event("window.onDidChangeActiveTextEditor").fire(activeEditor);
        if (!sameSequence(previous, editors))
          event("window.onDidChangeVisibleTextEditors").fire(editors);
        for (const { editor, value } of editorSnapshots) {
          const previousSelections = reportedSelections.get(editor);
          reportedSelections.set(editor, editor.selections);
          if (
            previousSelections &&
            !sameSequence(
              previousSelections,
              editor.selections,
              (a, b) =>
                a.anchor.isEqual(b.anchor) && a.active.isEqual(b.active),
            )
          ) {
            const kind = value.selectionKind;
            event("window.onDidChangeTextEditorSelection").fire({
              textEditor: editor,
              selections: editor.selections,
              kind: kind === 1 || kind === 2 || kind === 3 ? kind : undefined,
            });
          }
          const before = previousEditorState.get(editor);
          if (!before) continue;
          if (
            Object.keys(before.options).length !==
              Object.keys(editor.options).length ||
            Object.entries(editor.options).some(
              ([key, value]) => before.options[key] !== value,
            )
          )
            event("window.onDidChangeTextEditorOptions").fire({
              textEditor: editor,
              options: editor.options,
            });
          if (before.viewColumn !== editor.viewColumn)
            event("window.onDidChangeTextEditorViewColumn").fire({
              textEditor: editor,
              viewColumn: editor.viewColumn,
            });
          if (
            !sameSequence(before.visibleRanges, editor.visibleRanges, (a, b) =>
              a.isEqual(b),
            )
          )
            event("window.onDidChangeTextEditorVisibleRanges").fire({
              textEditor: editor,
              visibleRanges: editor.visibleRanges,
            });
        }
        if (themeKind && theme.kind !== themeKind) {
          theme = { kind: themeKind };
          event("window.onDidChangeActiveColorTheme").fire(theme);
        }
        if (focus !== undefined && focus !== focused) {
          focused = focus;
          event("window.onDidChangeWindowState").fire({
            focused,
            active: focused,
          });
        }
        return null;
      },
      async notebookEdit({ uri, session, cells }) {
        const notebook = requireNotebook(uri, session);
        const state = notebookState.get(notebook);
        while (state.workspaceEdit) await state.workspaceEdit;
        requireNotebook(uri, session);
        const edits = cells.map(({ id, text }) => {
          const cell = findNotebookCell(notebook, id);
          if (!cell || typeof text !== "string")
            throw new Error("Invalid notebook cell edit.");
          return { cell, text };
        });
        for (const { cell, text } of edits) {
          if (cell.document.getText() === text) continue;
          updateDocument({
            uri: cell.document.uri.toString(),
            text,
            isDirty: true,
          });
          notebookCellChanged(cell, { document: cell.document });
        }
        return true;
      },
      async notebookStructure({ uri, session, edit }) {
        const notebook = requireNotebook(uri, session);
        const state = notebookState.get(notebook);
        while (state.workspaceEdit) await state.workspaceEdit;
        requireNotebook(uri, session);
        const { cells } = notebookState.get(notebook);
        const result = (focusId) => ({
          focusId,
          ...notebookHistoryState(notebook),
        });
        if (edit.kind === "undo" || edit.kind === "redo") {
          const entry = (
            edit.kind === "undo" ? workspaceUndo : workspaceRedo
          ).at(-1);
          const top = state[edit.kind].at(-1);
          if (
            entry?.steps.some(
              (step) =>
                step.kind === "notebook" &&
                step.notebook === notebook &&
                (step.structure
                  ? step.structure === top
                  : step.priorStructure === state.undo.at(-1)),
            )
          ) {
            await replayWorkspaceEdit(edit.kind, uri);
            return result(null);
          }
          return result(replayNotebookStructure(notebook, edit.kind));
        }
        if (edit.kind === "insert" && [1, 2].includes(edit.cellKind)) {
          const anchor =
            edit.after === undefined
              ? undefined
              : findNotebookCell(notebook, edit.after);
          if (edit.after !== undefined && !anchor)
            throw new Error("The insertion cell is no longer open.");
          const index = anchor ? anchor.index + 1 : cells.length;
          const language =
            edit.cellKind === 1
              ? "markdown"
              : ((anchor?.kind === 2
                  ? anchor
                  : cells.find(({ kind }) => kind === 2)
                )?.document.languageId ?? "plaintext");
          const cell = makeNotebookCell(
            notebook,
            new api.NotebookCellData(edit.cellKind, "", language),
          );
          cells.splice(index, 0, cell);
          publishNotebookStructure(
            notebook,
            [
              {
                range: new api.NotebookRange(index, index),
                addedCells: [cell],
                removedCells: [],
              },
            ],
            [cell],
          );
          return result(notebookCellId(cell));
        }
        if (edit.kind === "move" && [-1, 1].includes(edit.direction)) {
          const cell = findNotebookCell(notebook, edit.id);
          if (!cell) throw new Error("The moved cell is no longer open.");
          const from = cell.index;
          const to = from + edit.direction;
          if (to < 0 || to >= cells.length) return result(null);
          cells.splice(from, 1);
          cells.splice(to, 0, cell);
          publishNotebookStructure(notebook, [
            {
              range: new api.NotebookRange(from, from + 1),
              addedCells: [],
              removedCells: [cell],
            },
            {
              range: new api.NotebookRange(to, to),
              addedCells: [cell],
              removedCells: [],
            },
          ]);
          return result(notebookCellId(cell));
        }
        throw new Error("Invalid notebook structure edit.");
      },
      notebookSave({ uri, session }) {
        return saveNotebook(requireNotebook(uri, session));
      },
      notebookRun({ uri, session, id }) {
        const notebook = requireNotebook(uri, session);
        const cell = findNotebookCell(notebook, id);
        if (cell?.kind !== api.NotebookCellKind.Code)
          throw new Error("Select a code cell to run.");
        if (notebookExecutions.has(cell) || dispatchingNotebookCells.has(cell))
          return false;
        const entry = notebookControllerFor(notebook, cell);
        if (!entry)
          throw new Error(
            `No notebook controller can run ${cell.document.languageId}.`,
          );
        dispatchingNotebookCells.add(cell);
        publishNotebookCell(cell);
        void (async () => {
          try {
            await host.scope.run(entry.owner, () =>
              entry.controller.executeHandler(
                [cell],
                notebook,
                entry.controller,
              ),
            );
          } catch (error) {
            if (notebook.isClosed || cell.document.isClosed) return;
            const execution =
              notebookExecutions.get(cell)?.execution ??
              entry.controller.createNotebookCellExecution(cell);
            await execution.appendOutput(
              new api.NotebookCellOutput([
                api.NotebookCellOutputItem.error(error),
              ]),
            );
            execution.end(false);
          } finally {
            dispatchingNotebookCells.delete(cell);
            publishNotebookCell(cell);
          }
        })().catch((error) =>
          emit("output", {
            text: String(error),
            level: "error",
            extension: entry.owner.id,
          }),
        );
        return true;
      },
      editorViewport({ editors: updates = [] }) {
        for (const { uri, visibleRanges } of updates) {
          const editor = editorModels.get(documentKey(uri));
          if (!editor || !editors.includes(editor)) continue;
          const next = visibleRanges.map(range);
          if (sameSequence(next, editor.visibleRanges, (a, b) => a.isEqual(b)))
            continue;
          editor.visibleRanges = next;
          event("window.onDidChangeTextEditorVisibleRanges").fire({
            textEditor: editor,
            visibleRanges: editor.visibleRanges,
          });
        }
        return null;
      },
      async documentWillSave({ uri, text, reason, languageId, saveId }) {
        if (!saveParticipants.size) return;
        const key = documentKey(uri);
        const document = updateDocument({
          uri,
          text,
          languageId,
          isDirty: true,
        });
        const deadline = performance.now() + 1500;
        const source = new api.CancellationTokenSource();
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => {
            source.cancel();
            resolve(null);
          }, 1500);
        });
        try {
          for (const participant of [...saveParticipants]) {
            if (document.isClosed || performance.now() >= deadline) break;
            if (!saveParticipants.has(participant) || participant.failures >= 3)
              continue;
            const version = document.version;
            const textBefore = document.getText();
            let dispatching = true;
            const pendingEdits = [];
            try {
              const returned = participant.notify(
                Object.freeze({
                  document,
                  reason,
                  waitUntil(value) {
                    if (!dispatching)
                      throw new Error(
                        "waitUntil must be called during save event dispatch",
                      );
                    pendingEdits.push(
                      Promise.resolve(value).then(
                        (edits) => ({ edits }),
                        (error) => ({ error }),
                      ),
                    );
                  },
                }),
              );
              // Only waitUntil delays the save. Observe errors from async listeners.
              void Promise.resolve(returned).catch((error) =>
                emit("output", {
                  name: participant.owner.id,
                  text: `Save listener: ${error.message ?? error}`,
                  level: "warn",
                }),
              );
              dispatching = false;
              const results = await Promise.race([
                Promise.all(pendingEdits),
                timeout,
              ]);
              if (!results || performance.now() >= deadline)
                throw new Error("Save listener exceeded the time budget");
              const rejected = results.find((result) =>
                Object.hasOwn(result, "error"),
              );
              if (rejected) throw rejected.error;
              if (document.version !== version || document.isClosed) break;
              const edits = results.flatMap(({ edits }) =>
                Array.isArray(edits) &&
                edits.every((edit) => edit instanceof api.TextEdit)
                  ? edits
                  : [],
              );
              if (edits.length) {
                const applied = await host.scope.run(participant.owner, () =>
                  applyEdits(
                    {
                      documents: [{ uri: key, textBefore, version, edits }],
                      saveId,
                    },
                    source.token,
                  ),
                );
                if (!applied) break;
              }
            } catch (error) {
              participant.failures++;
              emit("output", {
                name: participant.owner.id,
                text: `Save listener: ${error?.message ?? error}`,
                level: "warn",
              });
            } finally {
              dispatching = false;
            }
          }
        } finally {
          clearTimeout(timer);
          source.dispose();
        }
      },
      async documentSaved({ uri, text }) {
        const doc = documents.get(documentKey(uri));
        if (doc)
          updateDocument(
            { uri, text, isDirty: false, languageId: doc.languageId },
            "save",
          );
      },
      async handleUri({ uri }) {
        const value = Uri.parse(uri);
        await host.activateEvent("onUri");
        const handler = uriHandlers.get(value.authority.toLowerCase());
        if (!handler)
          throw new Error("No extension URI handler for " + value.authority);
        await handler.handleUri(value);
      },
      terminalState({ id, pid, closed, exitCode, active, reason }) {
        const terminal = terminals.find((t) => t._id === id);
        if (active) activateTerminal(terminal);
        if (!terminal) return;
        if (pid !== undefined) terminal._resolvePid(pid);
        if (closed) closeTerminal(terminal, exitCode, reason ?? 2);
      },
      async pseudoTerminalOpen({ id, dimensions }) {
        const terminal = terminals.find((t) => t._id === id);
        if (!terminal?._pty || terminal._closed) return;
        if (terminal._openPromise) return terminal._openPromise;
        terminal._openPromise = host.scope.run(terminal._ext, async () => {
          terminal._ptyOpened = true;
          for (const text of terminal._pendingOutput.splice(0))
            emit("pseudoTerminalOutput", { id, text });
          terminal._outputBytes = 0;
          await terminal._pty.open(dimensions);
          if (terminal._closed) return;
          terminal._ptyReady = true;
          for (const text of terminal._pendingInput.splice(0))
            await pseudoInput(terminal, text);
          terminal._inputBytes = 0;
        });
        try {
          await terminal._openPromise;
        } catch (error) {
          emit("notification", {
            kind: "error",
            message: `Pseudoterminal failed: ${error.message}`,
          });
          closeTerminal(terminal, undefined, 2);
          emit("terminalClose", { id });
          throw error;
        }
      },
      pseudoTerminalInput({ id, text }) {
        const terminal = terminals.find((t) => t._id === id);
        return terminal?._pty ? pseudoInput(terminal, String(text)) : undefined;
      },
      async pseudoTerminalResize({ id, dimensions }) {
        const terminal = terminals.find((t) => t._id === id);
        if (!terminal?._ptyOpened || terminal._closed) return;
        return host.scope.run(terminal._ext, () =>
          terminal._pty.setDimensions?.(dimensions),
        );
      },
      async languageFeature({ method, uri, position: pos, range: r, context }) {
        const doc = documents.get(documentKey(uri));
        if (!doc) return [];
        const result = [];
        for (const entry of languageProviders.values()) {
          if (!matches(entry.selector, doc)) continue;
          const fn = entry.provider[method];
          if (!fn) continue;
          const token = new api.CancellationTokenSource().token;
          let args = [];
          if (
            method === "provideCompletionItems" ||
            method === "provideInlineCompletionItems"
          )
            args = [doc, position(pos), token, context || { triggerKind: 0 }];
          else if (method === "provideCodeActions")
            args = [doc, range(r), context || { diagnostics: [] }, token];
          else if (method === "provideDocumentFormattingEdits")
            args = [doc, context || { tabSize: 2, insertSpaces: true }, token];
          else if (method === "provideDocumentRangeFormattingEdits")
            args = [
              doc,
              range(r),
              context || { tabSize: 2, insertSpaces: true },
              token,
            ];
          else if (method === "provideReferences")
            args = [
              doc,
              position(pos),
              context || { includeDeclaration: true },
              token,
            ];
          else if (
            method === "provideCodeLenses" ||
            method === "provideDocumentLinks" ||
            method === "provideFoldingRanges" ||
            method === "provideDocumentColors"
          )
            args = [doc, token];
          else if (method === "provideInlayHints")
            args = [
              doc,
              r ? range(r) : new Range(0, 0, doc.lineCount, 0),
              token,
            ];
          else if (method === "provideSignatureHelp")
            args = [
              doc,
              position(pos),
              token,
              {
                triggerKind: 1,
                isRetrigger: false,
                triggerCharacter: undefined,
                ...context,
              },
            ];
          else if (method === "provideRenameEdits")
            args = [doc, position(pos), context?.newName || "", token];
          else if (
            method === "provideIncomingCalls" ||
            method === "provideOutgoingCalls" ||
            method === "provideSupertypes" ||
            method === "provideSubtypes"
          )
            args = [context?.item, token];
          else if (
            method === "prepareCallHierarchy" ||
            method === "prepareTypeHierarchy"
          )
            args = [doc, position(pos), token];
          else if (method === "provideColorPresentations")
            args = [context?.color, { document: doc, range: range(r) }, token];
          else
            args = [
              doc,
              ...(pos ? [position(pos)] : r ? [range(r)] : []),
              token,
            ];
          let value = await host.scope.run(entry.ext, () =>
            fn.call(entry.provider, ...args),
          );
          if (
            method === "provideCodeLenses" &&
            context?.resolve &&
            Array.isArray(value) &&
            entry.provider.resolveCodeLens
          ) {
            value = await Promise.all(
              value.map(async (lens) =>
                lens.command
                  ? lens
                  : ((await host.scope.run(entry.ext, () =>
                      entry.provider.resolveCodeLens(lens, token),
                    )) ?? lens),
              ),
            );
          }
          if (method === "provideDocumentSemanticTokens" && value)
            value = {
              ...value,
              data: Array.from(value.data ?? []),
              legend: entry.options?.[0],
            };
          if (value) result.push(value);
        }
        return result;
      },
    },
    shutdown() {
      quickInput.shutdown();
      for (const terminal of [...terminals]) {
        closeTerminal(terminal, undefined, 1);
        emit("terminalClose", { id: terminal._id });
      }
      for (const dispose of watcherDisposables) dispose();
      for (const p of pending.values())
        p.reject(new Error("Extension host shutting down"));
      pending.clear();
    },
  };
  return runtime;
};
