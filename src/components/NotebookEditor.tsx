import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import type { NotebookCellPreview, NotebookPreview } from "../lib/types";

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
}: {
  notebook: NotebookPreview;
  onEdit: (index: number, text: string) => void;
  onRun: (index: number) => void;
}) {
  return (
    <section className="notebook-editor" aria-label="Notebook editor">
      {notebook.offline && (
        <p>
          The extension host restarted. Copy your unsaved edits into a reopened
          notebook.
        </p>
      )}
      {notebook.cells.length === 0 && <p>No cells</p>}
      {notebook.cells.map(
        ({ kind, languageId, text, outputs, running }, index) => (
          <section key={index} aria-label={`Cell ${index + 1}`}>
            <header>
              <span>{kind === 1 ? "Markdown" : languageId}</span>
              {kind === 2 && notebook.runnable && (
                <button
                  type="button"
                  disabled={running}
                  onClick={() => onRun(index)}
                >
                  {running ? "Running…" : "Run cell"}
                </button>
              )}
            </header>
            <textarea
              aria-label={`Cell ${index + 1} source`}
              spellCheck={false}
              rows={Math.min(14, Math.max(2, text.split("\n").length))}
              value={text}
              onChange={(event) => onEdit(index, event.currentTarget.value)}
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
