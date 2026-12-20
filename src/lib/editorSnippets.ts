import {
  ChangeSet,
  EditorSelection,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Text,
  type ChangeDesc,
} from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { pickedCompletion, type Completion } from "@codemirror/autocomplete";
import { EditorView, keymap, showTooltip } from "@codemirror/view";
import {
  Placeholder,
  SnippetParser,
  Text as SnippetText,
  Variable,
  type Transform,
} from "@qualified/vscode-snippet-parser";
import { filename } from "./types";
import { readClipboardText } from "./clipboard";
import { requestId } from "./requestId";

interface SnippetField {
  index: number;
  site: number;
  order: number;
  from: number;
  to: number;
  choice?: string[];
  transform?: Transform;
  parents: number[];
}
interface SnippetSession {
  fields: SnippetField[];
  active: number;
}
interface SnippetOptions {
  keepWhitespace?: boolean;
  undoStopBefore?: boolean;
  undoStopAfter?: boolean;
}
type Location = { from: number; to: number };
type AdditionalEdit = Location & { insert: string };
const setSnippet = StateEffect.define<SnippetSession | null>();

function activeFields(session: SnippetSession) {
  return session.fields.filter(
    (field) => field.index === session.active && !field.transform,
  );
}

function mapFields(
  session: SnippetSession,
  changes: ChangeDesc,
  edited = activeFields(session),
) {
  const editedSet = new Set(edited);
  const removed: Location[] = [];
  changes.iterChangedRanges((from, to) => {
    if (from < to) removed.push({ from, to });
  });
  return session.fields
    .filter(
      (field) =>
        !(
          field.parents.includes(session.active) &&
          removed.some(({ from, to }) => from <= field.from && to >= field.to)
        ),
    )
    .map((field) => {
      const follows = edited.some(
        (source) =>
          source.site === field.site &&
          source.order < field.order &&
          source.to === field.from,
      );
      const encloses = edited.some(
        (source) =>
          source.site === field.site &&
          source.parents.includes(field.index) &&
          source.from >= field.from &&
          source.to <= field.to,
      );
      const owned = editedSet.has(field) || encloses;
      return {
        ...field,
        from: changes.mapPos(field.from, follows && !owned ? 1 : -1),
        to: changes.mapPos(
          field.to,
          owned || (follows && field.from === field.to) ? 1 : -1,
        ),
      };
    });
}

const snippetSession = StateField.define<SnippetSession | null>({
  create: () => null,
  update(session, tr) {
    for (const effect of tr.effects)
      if (effect.is(setSnippet)) return effect.value;
    if (!session || tr.isUserEvent("undo") || tr.isUserEvent("redo"))
      return null;
    if (tr.docChanged)
      session = { ...session, fields: mapFields(session, tr.changes) };
    const fields = activeFields(session);
    return tr.newSelection.ranges.every(({ from, to }) =>
      fields.some((field) => from >= field.from && to <= field.to),
    )
      ? session
      : null;
  },
  provide: (field) =>
    showTooltip.compute([field], (state) => {
      const session = state.field(field);
      const choice =
        session && activeFields(session).find(({ choice }) => choice?.length);
      return choice?.choice
        ? {
            pos: choice.from,
            end: choice.to,
            create(view) {
              const menu = document.createElement("select");
              menu.setAttribute("aria-label", "Snippet choice");
              for (const value of choice.choice!)
                menu.add(new Option(value, value));
              menu.value = state.doc.sliceString(choice.from, choice.to);
              menu.addEventListener("change", () =>
                chooseSnippetValue(view, menu.value),
              );
              return { dom: menu };
            },
          }
        : null;
    }),
});

function fieldSelection(fields: readonly SnippetField[], index: number) {
  return EditorSelection.create(
    fields
      .filter((field) => field.index === index && !field.transform)
      .map(({ from, to }) => EditorSelection.range(from, to)),
  );
}

function chooseSnippetValue(view: EditorView, value: string) {
  const session = view.state.field(snippetSession);
  if (!session || view.state.readOnly) return;
  const changes = view.state.changes(
    activeFields(session).map(({ from, to }) => ({ from, to, insert: value })),
  );
  const fields = mapFields(session, changes);
  view.dispatch({
    changes,
    selection: fieldSelection(fields, session.active),
    effects: setSnippet.of({ ...session, fields }),
    userEvent: "input.snippet",
  });
  view.focus();
}

function moveSnippet(view: EditorView, direction: number): boolean {
  const session = view.state.field(snippetSession);
  if (!session) return false;
  const indices = [
    ...new Set(
      session.fields
        .filter((field) => !field.transform)
        .map((field) => field.index),
    ),
  ].sort((a, b) => (a || Infinity) - (b || Infinity));
  const next = indices[indices.indexOf(session.active) + direction];
  if (next === undefined) return false;
  const sources = activeFields(session);
  const transformed = session.fields.filter(
    (field) => field.index === session.active && field.transform,
  );
  const changes = view.state.changes(
    transformed.map((field) => {
      const source = sources.find((candidate) => candidate.site === field.site);
      return {
        from: field.from,
        to: field.to,
        insert: field.transform!.resolve(
          source ? view.state.doc.sliceString(source.from, source.to) : "",
        ),
      };
    }),
  );
  const fields = mapFields(session, changes, transformed);
  view.dispatch({
    changes,
    selection: fieldSelection(fields, next),
    effects: setSnippet.of(next === 0 ? null : { fields, active: next }),
    scrollIntoView: true,
    userEvent: "select.command",
  });
  return true;
}

export const liveSnippetEditing = [
  snippetSession,
  Prec.high(
    keymap.of([
      {
        key: "Tab",
        run: (view) => moveSnippet(view, 1),
        shift: (view) => moveSnippet(view, -1),
      },
      {
        key: "Escape",
        run: (view) => {
          if (!view.state.field(snippetSession)) return false;
          view.dispatch({ effects: setSnippet.of(null) });
          return true;
        },
      },
    ]),
  ),
];

function expandSnippet(
  template: string,
  state: EditorState,
  location: Location,
  context: { path: string; workspaceRoot?: string; clipboard?: string },
  site: number,
  keepWhitespace: boolean,
) {
  const snippet = new SnippetParser().parse(template, true, true);
  const line = state.doc.lineAt(location.from);
  const root = context.workspaceRoot?.replace(/\\/g, "/").replace(/\/$/, "");
  const documentPath = context.path.replace(/\\/g, "/");
  const path =
    root && !/^(?:\/|[\w+.-]+:)/.test(documentPath)
      ? root + "/" + documentPath
      : documentPath;
  const name = filename(path);
  const directory = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const selected = state.doc.sliceString(location.from, location.to);
  const word = state.wordAt(location.from);
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const utcOffset = -now.getTimezoneOffset();
  const comments = state.languageDataAt<{
    line?: string;
    block?: { open: string; close: string };
  }>("commentTokens", location.from)[0];
  const variables: Record<string, string | undefined> = {
    TM_SELECTED_TEXT: selected || undefined,
    TM_CURRENT_LINE: line.text,
    TM_CURRENT_WORD: word ? state.sliceDoc(word.from, word.to) : undefined,
    TM_LINE_INDEX: String(line.number - 1),
    TM_LINE_NUMBER: String(line.number),
    TM_FILENAME: name,
    TM_FILENAME_BASE: name.replace(/(?<=.)\.[^.]*$/, ""),
    TM_DIRECTORY: directory,
    TM_DIRECTORY_BASE: filename(directory),
    TM_FILEPATH: path,
    RELATIVE_FILEPATH:
      root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path,
    WORKSPACE_NAME: root ? filename(root) : undefined,
    WORKSPACE_FOLDER: root,
    CURSOR_INDEX: String(site),
    CURSOR_NUMBER: String(site + 1),
    CLIPBOARD: context.clipboard,
    CURRENT_YEAR: String(now.getFullYear()),
    CURRENT_YEAR_SHORT: String(now.getFullYear()).slice(-2),
    CURRENT_MONTH: pad(now.getMonth() + 1),
    CURRENT_MONTH_NAME: now.toLocaleString("en", { month: "long" }),
    CURRENT_MONTH_NAME_SHORT: now.toLocaleString("en", { month: "short" }),
    CURRENT_DATE: pad(now.getDate()),
    CURRENT_DAY_NAME: now.toLocaleString("en", { weekday: "long" }),
    CURRENT_DAY_NAME_SHORT: now.toLocaleString("en", { weekday: "short" }),
    CURRENT_HOUR: pad(now.getHours()),
    CURRENT_MINUTE: pad(now.getMinutes()),
    CURRENT_SECOND: pad(now.getSeconds()),
    CURRENT_MILLISECOND: String(now.getMilliseconds()).padStart(3, "0"),
    CURRENT_SECONDS_UNIX: String(Math.floor(now.getTime() / 1000)),
    CURRENT_MILLISECONDS_UNIX: String(now.getTime()),
    CURRENT_TIMEZONE_OFFSET:
      (utcOffset < 0 ? "-" : "+") +
      pad(Math.floor(Math.abs(utcOffset) / 60)) +
      ":" +
      pad(Math.abs(utcOffset) % 60),
    CURRENT_TIMEZONE_NAME: Intl.DateTimeFormat().resolvedOptions().timeZone,
    RANDOM: String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0"),
    RANDOM_HEX: Math.floor(Math.random() * 0x1000000)
      .toString(16)
      .padStart(6, "0"),
    UUID: requestId(),
    LINE_COMMENT: comments?.line,
    BLOCK_COMMENT_START: comments?.block?.open,
    BLOCK_COMMENT_END: comments?.block?.close,
  };
  snippet.resolveVariables({
    resolve: ({ name }) =>
      Object.hasOwn(variables, name) ? variables[name] : undefined,
  });
  const unknown: Variable[] = [];
  snippet.walk((marker) => {
    if (
      marker instanceof Variable &&
      !marker.children.length &&
      !Object.hasOwn(variables, marker.name)
    )
      unknown.push(marker);
    return true;
  });
  let nextIndex =
    Math.max(0, ...snippet.placeholders.map(({ index }) => index)) + 1;
  const unknownIndices = new Map<string, number>();
  for (const variable of unknown) {
    if (!unknownIndices.has(variable.name))
      unknownIndices.set(variable.name, nextIndex++);
    snippet.replace(variable, [
      new Placeholder(unknownIndices.get(variable.name)!).appendChild(
        new SnippetText(variable.name),
      ),
    ]);
  }
  const defaults = new Map<number, string>();
  for (const field of snippet.placeholders)
    if (!field.transform && !defaults.has(field.index))
      defaults.set(field.index, field.toString());
  for (const field of snippet.placeholders)
    if (field.transform)
      snippet.replace(field, [
        Object.assign(new Placeholder(field.index), {
          transform: field.transform,
        }).appendChild(
          new SnippetText(
            field.transform.resolve(defaults.get(field.index) ?? ""),
          ),
        ),
      ]);
  const text = snippet.toString();
  const padding = keepWhitespace ? "" : /^\s*/.exec(line.text)![0];
  const indentChanges = ChangeSet.of(
    padding
      ? Array.from(text.matchAll(/\n/g), ({ index }) => ({
          from: index + 1,
          insert: padding,
        }))
      : [],
    text.length,
  );
  const fields = snippet.placeholders.map((field, order): SnippetField => {
    const from = snippet.offset(field),
      to = from + snippet.fullLen(field);
    return {
      index: field.index,
      site,
      order,
      from: indentChanges.mapPos(from, 1),
      to: indentChanges.mapPos(to, from === to ? 1 : -1),
      choice: field.choice?.options.map(({ value }) => value),
      transform: field.transform,
      parents: snippet.enclosingPlaceholders(field).map(({ index }) => index),
    };
  });
  return { text: indentChanges.apply(Text.of(text.split("\n"))), fields };
}

export async function insertEditorSnippet(
  view: EditorView,
  template: string,
  locations: readonly Location[],
  context: { path: string; workspaceRoot?: string },
  options: SnippetOptions = {},
  completion?: {
    item: Completion;
    additionalEdits?: readonly AdditionalEdit[];
  },
) {
  const state = view.state;
  if (state.readOnly || !locations.length) return false;
  const clipboard = SnippetParser.guessNeedsClipboard(template)
    ? await readClipboardText().catch(() => undefined)
    : undefined;
  if (
    view.state.doc !== state.doc ||
    (completion && view.state.selection !== state.selection) ||
    view.state.readOnly ||
    !view.dom.isConnected
  )
    return false;
  const replacements = [
    ...(completion?.additionalEdits ?? []).map(({ from, to, insert }) => ({
      from,
      to,
      text: state.toText(insert),
      fields: [],
    })),
    ...locations.map((location, site) => ({
      ...location,
      ...expandSnippet(
        template.replace(/\r\n/g, "\n"),
        state,
        location,
        { ...context, clipboard },
        site,
        !!options.keepWhitespace,
      ),
    })),
  ].sort((a, b) => a.from - b.from || a.to - b.to);
  let previous: Location | undefined;
  let delta = 0;
  const fields: SnippetField[] = [];
  for (const replacement of replacements) {
    if (
      replacement.from < 0 ||
      replacement.to > state.doc.length ||
      replacement.from > replacement.to ||
      (previous &&
        (previous.to > replacement.from ||
          (!completion && previous.from === replacement.from)))
    )
      return false;
    const start = replacement.from + delta;
    fields.push(
      ...replacement.fields.map((field) => ({
        ...field,
        from: field.from + start,
        to: field.to + start,
      })),
    );
    delta += replacement.text.length - (replacement.to - replacement.from);
    previous = replacement;
  }
  const active = Math.min(
    ...fields
      .filter((field) => !field.transform && field.index > 0)
      .map((field) => field.index),
  );
  const undoBefore = options.undoStopBefore !== false;
  const undoAfter = options.undoStopAfter !== false;
  view.dispatch({
    changes: replacements.map(({ from, to, text }) => ({
      from,
      to,
      insert: text,
    })),
    selection: fieldSelection(fields, Number.isFinite(active) ? active : 0),
    effects: setSnippet.of(Number.isFinite(active) ? { fields, active } : null),
    annotations: [
      ...(undoBefore || undoAfter
        ? [
            isolateHistory.of(
              undoBefore && undoAfter
                ? "full"
                : undoBefore
                  ? "before"
                  : "after",
            ),
          ]
        : []),
      ...(completion ? [pickedCompletion.of(completion.item)] : []),
    ],
    scrollIntoView: true,
    userEvent: completion ? "input.complete" : "input.snippet",
  });
  return true;
}

export function applySnippetCompletion(
  view: EditorView,
  completion: Completion,
  template: string,
  from: number,
  to: number,
  context: Parameters<typeof insertEditorSnippet>[3],
  additionalEdits?: readonly AdditionalEdit[],
) {
  const { doc, selection } = view.state;
  const prefix = doc.sliceString(from, to);
  const locations = selection.ranges.flatMap((range) => {
    const start = range.from + from - selection.main.from;
    const end =
      to === selection.main.from
        ? range.to
        : range.from + to - selection.main.from;
    return range === selection.main ||
      (start >= 0 &&
        end <= doc.length &&
        (from === to || doc.sliceString(start, end) === prefix))
      ? [{ from: start, to: end }]
      : [];
  });
  void insertEditorSnippet(
    view,
    template,
    locations,
    context,
    {},
    {
      item: completion,
      additionalEdits,
    },
  );
}
