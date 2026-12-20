import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import type {
  NotebookCellPreview,
  NotebookPreview,
  NotebookStructureEdit,
} from "../lib/types";

type Output = NonNullable<NotebookCellPreview["outputs"]>[number];

function NotebookOutput({ mime, value }: Output) {
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime))
    return <img alt="Cell output" src={`data:${mime};base64,${value}`} />;
  if (mime === "text/markdown" || mime === "text/html")
    return (
      <ReactMarkdown
        skipHtml={mime === "text/markdown"}
        rehypePlugins={mime === "text/html" ? [rehypeRaw, rehypeSanitize] : []}
        components={{
          a: ({ children }) => <span>{children}</span>,
          img: () => null,
        }}
        urlTransform={() => ""}
      >
        {value}
      </ReactMarkdown>
    );
  let text = value;
  if (
    mime === "application/json" ||
    mime === "application/vnd.code.notebook.error"
  ) {
    try {
      const data = JSON.parse(value);
      text =
        mime === "application/json"
          ? JSON.stringify(data, null, 2)
          : typeof data?.stack === "string" && data.stack
            ? data.stack
            : [data?.name, data?.message]
                .filter((part) => typeof part === "string")
                .join(": ") || value;
    } catch {
      // Preserve the supplied text when the output was malformed.
    }
  }
  return <pre>{text}</pre>;
}

export default function NotebookEditor({
  notebook,
  onEdit,
  onRun,
  onStructure,
}: {
  notebook: NotebookPreview;
  onEdit: (id: string, text: string) => void;
  onRun: (id: string) => void;
  onStructure: (edit: NotebookStructureEdit) => Promise<string | null>;
}) {
  const [changing, setChanging] = useState(false);
  const [focusCell, setFocusCell] = useState<string | null>(null);
  const currentCell = useRef<string>(undefined);
  const inputs = useRef(new Map<string, HTMLTextAreaElement>());
  useLayoutEffect(() => {
    if (!focusCell) return;
    const input = inputs.current.get(focusCell);
    if (!input) return;
    input.focus();
    setFocusCell(null);
  }, [focusCell, notebook.cells]);
  async function change(edit: NotebookStructureEdit) {
    setChanging(true);
    try {
      const id = await onStructure(edit);
      if (id) setFocusCell(id);
    } finally {
      setChanging(false);
    }
  }
  function add(cellKind: 1 | 2) {
    const after = notebook.cells.find(
      ({ id }) => id === currentCell.current,
    )?.id;
    void change({ kind: "insert", cellKind, after });
  }
  return (
    <section className="notebook-editor" aria-label="Notebook editor">
      {notebook.offline && (
        <p>
          The extension host restarted. Copy your unsaved edits into a reopened
          notebook.
        </p>
      )}
      {!notebook.offline && (
        <div
          className="notebook-actions"
          role="group"
          aria-label="Insert cells"
        >
          <button type="button" disabled={changing} onClick={() => add(2)}>
            Add code cell
          </button>
          <button type="button" disabled={changing} onClick={() => add(1)}>
            Add Markdown cell
          </button>
        </div>
      )}
      {notebook.cells.length === 0 && <p>No cells</p>}
      {notebook.cells.map(
        ({ id, kind, languageId, text, outputs, running }, index) => (
          <section key={id} aria-label={`Cell ${index + 1}`}>
            <header>
              <span>{kind === 1 ? "Markdown" : languageId}</span>
              <div className="notebook-actions">
                {!notebook.offline && (
                  <>
                    <button
                      type="button"
                      aria-label={`Move cell ${index + 1} up`}
                      disabled={changing || index === 0}
                      onClick={() =>
                        void change({ kind: "move", id, direction: -1 })
                      }
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`Move cell ${index + 1} down`}
                      disabled={changing || index === notebook.cells.length - 1}
                      onClick={() =>
                        void change({ kind: "move", id, direction: 1 })
                      }
                    >
                      ↓
                    </button>
                  </>
                )}
                {kind === 2 && notebook.runnable && (
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => onRun(id)}
                  >
                    {running ? "Running…" : "Run cell"}
                  </button>
                )}
              </div>
            </header>
            <textarea
              aria-label={`Cell ${index + 1} source`}
              spellCheck={false}
              rows={Math.min(14, Math.max(2, text.split("\n").length))}
              value={text}
              ref={(input) => {
                if (input) inputs.current.set(id, input);
                else inputs.current.delete(id);
              }}
              onFocus={() => {
                currentCell.current = id;
              }}
              onChange={(event) => onEdit(id, event.currentTarget.value)}
            />
            {outputs && outputs.length > 0 && (
              <div
                className="notebook-outputs"
                aria-label={`Cell ${index + 1} output`}
              >
                {outputs.map((output, index) => (
                  <NotebookOutput key={index} {...output} />
                ))}
              </div>
            )}
          </section>
        ),
      )}
    </section>
  );
}
import { useLayoutEffect, useRef, useState } from "react";
