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

import Skeleton from "./ui/Skeleton";
import ErrorToast from "./ui/ErrorToast";
import { useEffect, useRef, useState } from "react";
import { Code, ImageOff, Maximize, Minus, Plus } from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { invoke } from "../lib/native";
import type { FilePreviewKind } from "../lib/filePreview";
function MediaPreview({
  path,
  kind,
  source,
  onSource,
}: {
  path: string;
  kind: FilePreviewKind;
  source?: string;
  onSource?: () => void;
}) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState<number | null>(null);
  const [dimensions, setDimensions] = useState("");
  useEffect(() => {
    let current = true;
    setUrl("");
    setError("");
    setDimensions("");
    setZoom(null);
    if (source !== undefined) {
      setUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`);
    } else {
      void invoke<string>(
        kind === "image" ? "read_preview_image" : "read_preview_media",
        { path },
      )
        .then((value) => {
          if (current)
            setUrl(
              value.startsWith("devyy-media:")
                ? convertFileSrc(
                    value.slice("devyy-media:".length),
                    "devyy-media",
                  )
                : value,
            );
        })
        .catch((error) => {
          if (current) setError(String(error));
        });
    }
    return () => {
      current = false;
    };
  }, [path, kind, source]);
  return (
    <section className="file-preview" aria-label={`Preview ${path}`}>
      <header className="file-preview-toolbar">
        <span>
          {kind === "image"
            ? dimensions || "Image"
            : kind === "audio"
              ? "Audio"
              : "Video"}
        </span>
        {kind === "image" && (
          <>
            <button
              title="Zoom out"
              aria-label="Zoom out"
              onClick={() =>
                setZoom((value) => Math.max(0.1, (value ?? 1) / 1.25))
              }
            >
              <Minus size={14} />
            </button>
            <button
              className="preview-zoom"
              title="Actual size"
              onClick={() => setZoom(1)}
            >
              {zoom === null ? "Fit" : `${Math.round(zoom * 100)}%`}
            </button>
            <button
              title="Zoom in"
              aria-label="Zoom in"
              onClick={() =>
                setZoom((value) => Math.min(8, (value ?? 1) * 1.25))
              }
            >
              <Plus size={14} />
            </button>
            <button
              title="Fit image"
              aria-label="Fit image"
              onClick={() => setZoom(null)}
            >
              <Maximize size={14} />
            </button>
          </>
        )}
        {onSource && (
          <button onClick={onSource}>
            <Code size={14} /> Source
          </button>
        )}
      </header>
      <div
        className={`file-preview-canvas ${zoom === null ? "fit" : "zoomed"}`}
      >
        {error ? (
          <div className="file-preview-error" role="status">
            <ImageOff size={26} />
            <strong>Preview unavailable</strong>
            <ErrorToast message={error} />
          </div>
        ) : !url ? (
          <Skeleton variant="media" label="Loading file preview" />
        ) : kind === "image" ? (
          <img
            src={url}
            alt={path}
            draggable={false}
            onError={() =>
              setError(
                "This image format cannot be decoded by your system webview.",
              )
            }
            onLoad={(event) =>
              setDimensions(
                `${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`,
              )
            }
            style={
              zoom === null
                ? undefined
                : {
                    width: dimensions
                      ? `${Number(dimensions.split(" × ")[0]) * zoom}px`
                      : undefined,
                    maxWidth: "none",
                    maxHeight: "none",
                  }
            }
          />
        ) : kind === "audio" ? (
          <audio
            src={url}
            controls
            preload="metadata"
            onError={() =>
              setError("This audio format cannot be played on this system.")
            }
          />
        ) : (
          <video
            src={url}
            controls
            preload="metadata"
            onError={() =>
              setError("This video format cannot be played on this system.")
            }
          />
        )}
      </div>
    </section>
  );
}

const HEX_PAGE_SIZE = 4096;

function BinaryPreview({ path }: { path: string }) {
  const [page, setPage] = useState<{
    offset: number;
    size: number;
    bytes: number[];
  }>();
  const [chunks, setChunks] = useState<string[]>([]);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function preview(offset = 0) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await invoke<NonNullable<typeof page>>(
        "read_binary_preview",
        { path, offset },
      );
      if (page && result.offset <= page.offset) return;
      const lines: string[] = [];
      for (let index = 0; index < result.bytes.length; index += 16) {
        const values = result.bytes
          .slice(index, index + 16)
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join(" ");
        lines.push(
          `${(result.offset + index).toString(16).padStart(6, "0")}  ${values}`,
        );
      }
      setChunks((previous) => [...previous, lines.join("\n")]);
      setPage(result);
    } catch (error) {
      setError(String(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="file-preview" aria-label={`Binary preview ${path}`}>
      <header className="file-preview-toolbar">
        <span>Read-only hex preview</span>
      </header>
      {error && <ErrorToast message={error} />}
      {!page ? (
        <div className="file-preview-error">
          <strong>This file can’t be displayed as text.</strong>
          <p>Scroll through the file in a read-only hex viewer.</p>
          <button
            className="button"
            type="button"
            aria-busy={busy}
            disabled={busy}
            onClick={() => void preview()}
          >
            Open hex preview
          </button>
        </div>
      ) : (
        <pre
          className="file-binary-content"
          aria-label="Hex preview"
          aria-busy={busy}
          tabIndex={0}
          onScroll={(event) => {
            const view = event.currentTarget;
            const next = page.offset + HEX_PAGE_SIZE;
            if (
              page.bytes.length === HEX_PAGE_SIZE &&
              next < page.size &&
              view.scrollHeight - view.scrollTop - view.clientHeight < 120
            ) {
              void preview(next);
            }
          }}
        >
          {chunks.join("\n") || "Empty file"}
        </pre>
      )}
    </section>
  );
}

export default function FilePreview(props: Parameters<typeof MediaPreview>[0]) {
  return props.kind === "binary" ? (
    <BinaryPreview key={props.path} path={props.path} />
  ) : (
    <MediaPreview {...props} />
  );
}
