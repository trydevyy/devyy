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

import { flushSync } from "react-dom";
import ErrorToast from "./ui/ErrorToast";
import { writeAIContextDrag } from "../lib/aiContext";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  ChevronDown,
  MoreHorizontal,
  Plus,
  Pencil,
  FolderPlus,
  RefreshCw,
} from "lucide-react";
import { filename, type FileEntry, type GitChange } from "../lib/types";
import FileIcon from "./FileIcon";
export { default as FileIcon } from "./FileIcon";

interface Props {
  root: string;
  files: FileEntry[];
  active: string;
  dirty: Set<string>;
  changes: GitChange[];
  ignored: ReadonlyMap<string, string[]>;
  expanded?: Set<string>;
  onExpandedChange?: (expanded: Set<string>) => void;
  onOpen: (path: string) => void;
  onExpand?: (path: string) => void;
  onNew: (directory: boolean) => void;
  onRename: (path: string) => void;
  onDelete: (path: string) => void;
  onRefresh: () => void;
  onMenu: (e: React.MouseEvent, path: string, selectedPaths?: string[]) => void;
  onEmptyMenu: (e: React.MouseEvent) => void;
  onDropFiles?: (files: FileList | File[], targetDir?: string) => void;
  onMove: (path: string, destination: string) => Promise<void>;
}
const treeRowHeight = 30;
const overscan = 34;
const bufferGuard = 15;
const collator = new Intl.Collator();
const FILE_MOVE_MIME = "application/x-devyy-file-move";
export default function FileTree(p: Props) {
  const [internalExpanded, setInternalExpanded] = useState<Set<string>>(
    () => p.expanded ?? new Set(["src"]),
  );
  const expanded = p.expanded ?? internalExpanded;
  const setExpanded = (
    updater: Set<string> | ((prev: Set<string>) => Set<string>),
  ) => {
    const next = typeof updater === "function" ? updater(expanded) : updater;
    if (p.onExpandedChange) {
      p.onExpandedChange(next);
    } else {
      setInternalExpanded(next);
    }
  };
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const lastFocused = useRef<string | null>(null);
  const [treeDropActive, setTreeDropActive] = useState(false);
  const [dragging, setDragging] = useState("");
  const draggedPaths = useRef<string[]>([]);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [moveError, setMoveError] = useState("");
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const hovered = useRef<string | null>(null);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  function resetDrag() {
    clearTimeout(hoverTimer.current);
    hovered.current = null;
    setDragging("");
    draggedPaths.current = [];
    setDropTarget(null);
    setTreeDropActive(false);
  }
  function canMove(target: string) {
    const paths = draggedPaths.current;
    return (
      paths.every(
        (path) => target !== path && !target.startsWith(path + "/"),
      ) && paths.some((path) => path !== moveDestination(path, target))
    );
  }
  function moveDestination(path: string, target: string) {
    return target ? `${target}/${filename(path)}` : filename(path);
  }
  function dragOver(event: React.DragEvent, target: string) {
    const internal = event.dataTransfer.types.includes(FILE_MOVE_MIME);
    if (!internal && !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    const accepted = internal ? canMove(target) : !!p.onDropFiles;
    event.dataTransfer.dropEffect = accepted
      ? internal
        ? "move"
        : "copy"
      : "none";
    setDropTarget(accepted ? target : null);
    setTreeDropActive(accepted && !target);
    if (hovered.current !== target) {
      clearTimeout(hoverTimer.current);
      hovered.current = target;
      if (accepted && target && !expanded.has(target))
        hoverTimer.current = setTimeout(() => {
          p.onExpand?.(target);
          setExpanded((old) => new Set([...old, target]));
        }, 650);
    }
  }
  function drop(event: React.DragEvent, target: string) {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer.types.includes(FILE_MOVE_MIME)) {
      try {
        const data = JSON.parse(event.dataTransfer.getData(FILE_MOVE_MIME));
        if (data.root === p.root && data.path === dragging && canMove(target)) {
          const paths = draggedPaths.current;
          setMoveError("");
          if (target) setExpanded((old) => new Set([...old, target]));
          void (async () => {
            const errors: string[] = [];
            for (const path of paths) {
              const destination = moveDestination(path, target);
              if (path === destination) continue;
              try {
                await p.onMove(path, destination);
              } catch (error) {
                errors.push(`${path} — ${String(error)}`);
              }
            }
            if (errors.length) setMoveError(errors.join("\n"));
          })();
        }
      } catch {
        setMoveError("Could not move this item. Try again.");
      }
    } else if (event.dataTransfer.files.length)
      p.onDropFiles?.(event.dataTransfer.files, target);
    resetDrag();
  }
  const children = useMemo(() => {
    const groups = new Map<string, FileEntry[]>();
    for (const file of p.files) {
      const parent = file.path.slice(
        0,
        Math.max(0, file.path.lastIndexOf("/")),
      );
      const siblings = groups.get(parent) ?? [];
      siblings.push(file);
      groups.set(parent, siblings);
    }
    for (const siblings of groups.values())
      siblings.sort(
        (a, b) =>
          Number(b.directory) - Number(a.directory) ||
          collator.compare(a.name, b.name),
      );
    return groups;
  }, [p.files]);
  const treeDirectories = useMemo(
    () =>
      new Set(
        p.files.filter((file) => file.directory).map((file) => file.path),
      ),
    [p.files],
  );
  const changes = useMemo(
    () => new Map(p.changes.map((c) => [c.path, c])),
    [p.changes],
  );
  const ignored = useMemo(
    () => new Set(Array.from(p.ignored.values()).flat()),
    [p.ignored],
  );
  function isIgnored(path: string) {
    while (path) {
      if (ignored.has(path)) return true;
      path = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    }
    return false;
  }
  const rows = useMemo(() => {
    const list: { file: FileEntry; depth: number }[] = [];
    const walk = (parent: string, depth: number) => {
      for (const file of children.get(parent) ?? []) {
        list.push({ file, depth });
        if (file.directory && expanded.has(file.path))
          walk(file.path, depth + 1);
      }
    };
    walk("", 0);
    return list;
  }, [children, expanded]);
  const paths = useMemo(() => rows.map(({ file }) => file.path), [rows]);
  const viewport = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 96 });
  const rendered = useRef(range);
  rendered.current = range;
  const viewportHeight = useRef(0);
  const virtual = rows.length > 150;

  function measure(urgent = false) {
    const element = viewport.current;
    if (!element) return;
    const first = Math.max(0, Math.floor(element.scrollTop / treeRowHeight));
    const count = Math.ceil(viewportHeight.current / treeRowHeight) + 1;
    const last = Math.min(rows.length, first + count);
    const previous = rendered.current;
    if (
      previous.end <= rows.length &&
      first >= previous.start + (previous.start === 0 ? 0 : bufferGuard) &&
      last <= previous.end - (previous.end === rows.length ? 0 : bufferGuard)
    )
      return;

    const start = Math.max(0, Math.min(first, rows.length - count) - overscan);
    const end = Math.min(rows.length, start + count + 2 * overscan);
    if (start === previous.start && end === previous.end) return;
    const next = { start, end };
    // Refill the window before the webview paints another scroll frame.
    if (urgent) flushSync(() => setRange(next));
    else setRange(next);
  }

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!virtual || !element) return;
    const resize = () => {
      viewportHeight.current = element.clientHeight;
      measure();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, [virtual, rows.length]);
  const start = virtual
    ? Math.min(range.start, Math.max(0, rows.length - 1))
    : 0;
  const end = virtual ? Math.min(rows.length, range.end) : rows.length;
  const draggingIndex = dragging ? paths.indexOf(dragging) : -1;
  function openTreeEntry(file: FileEntry) {
    if (!file.directory) {
      p.onOpen(file.path);
      return;
    }
    if (!expanded.has(file.path)) p.onExpand?.(file.path);
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(file.path)) next.delete(file.path);
      else next.add(file.path);
      return next;
    });
  }
  function renderRow({ file, depth }: (typeof rows)[number], index: number) {
    const open = expanded.has(file.path),
      change = changes.get(file.path),
      isSelected = p.active === file.path || selected.has(file.path);
    return (
      <div
        key={file.path}
        style={
          virtual
            ? {
                position: "absolute",
                top: index * treeRowHeight,
                width: "100%",
              }
            : undefined
        }
      >
        <div
          className={`tree-row ${isSelected ? "selected" : ""} ${dropTarget === file.path ? "tree-drop-target" : ""} ${dragging === file.path ? "tree-dragging" : ""}`}
          data-folder={file.directory || undefined}
          data-ignored={isIgnored(file.path) || undefined}
          data-current={p.active === file.path || undefined}
          data-multi-selected={(isSelected && selected.size > 1) || undefined}
          style={{ paddingLeft: 14 + depth * 16 }}
          onContextMenu={(e) => {
            if (selected.has(file.path) && selected.size > 1) {
              p.onMenu(e, file.path, Array.from(selected));
            } else {
              setSelected(new Set([file.path]));
              lastFocused.current = file.path;
              p.onMenu(e, file.path, [file.path]);
            }
          }}
          onDragOver={(e) => {
            if (file.directory) dragOver(e, file.path);
          }}
          onDrop={(e) => {
            if (file.directory) drop(e, file.path);
          }}
        >
          <button
            className="tree-file"
            aria-expanded={file.directory ? open : undefined}
            aria-current={p.active === file.path ? "true" : undefined}
            draggable
            onDragStart={(event) => {
              setDragging(file.path);
              setMoveError("");
              event.dataTransfer.effectAllowed = "copyMove";
              const dragPaths =
                selected.has(file.path) && selected.size > 1
                  ? Array.from(selected)
                  : [file.path];
              const selectedPaths = new Set(dragPaths);
              draggedPaths.current = dragPaths.filter((path) => {
                for (
                  let slash = path.lastIndexOf("/");
                  slash >= 0;
                  slash = path.lastIndexOf("/", slash - 1)
                ) {
                  if (selectedPaths.has(path.slice(0, slash))) return false;
                  if (slash === 0) break;
                }
                return true;
              });
              event.dataTransfer.setData(
                FILE_MOVE_MIME,
                JSON.stringify({
                  root: p.root,
                  path: file.path,
                  paths: dragPaths,
                }),
              );
              event.dataTransfer.setData("text/plain", dragPaths.join("\n"));
              writeAIContextDrag(
                event.dataTransfer,
                dragPaths.map((itemPath) => {
                  const isDir = treeDirectories.has(itemPath);
                  return {
                    kind: isDir ? "folder" : "file",
                    id: itemPath,
                  };
                }),
              );
            }}
            onDragEnd={resetDrag}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey) {
                setSelected((prev) => {
                  const next = new Set(prev);
                  if (next.has(file.path)) next.delete(file.path);
                  else next.add(file.path);
                  return next;
                });
                lastFocused.current = file.path;
                return;
              }
              if (event.shiftKey && lastFocused.current) {
                const visible = paths;
                const from = visible.indexOf(lastFocused.current);
                const to = visible.indexOf(file.path);
                if (from !== -1 && to !== -1) {
                  const [start, end] = from < to ? [from, to] : [to, from];
                  setSelected(new Set(visible.slice(start, end + 1)));
                  return;
                }
              }
              setSelected(new Set([file.path]));
              lastFocused.current = file.path;
              openTreeEntry(file);
            }}
            data-path={file.path}
            title={file.path}
          >
            {file.directory ? (
              <>
                {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <FileIcon path={file.path} directory expanded={open} compact />
              </>
            ) : (
              <>
                <span className="tree-spacer" />
                <FileIcon path={file.path} compact />
              </>
            )}
            <span className="filename">{filename(file.path)}</span>
            {dropTarget === file.path && (
              <small className="tree-drop-label">
                {dragging ? "Move here" : "Copy here"}
              </small>
            )}
            {p.dirty.has(file.path) && (
              <Pencil size={10} aria-label="Unsaved changes" />
            )}
            {change && (
              <span className="git-letter">
                {change.worktree.trim() || change.index}
              </span>
            )}
          </button>
          <button
            className="tree-more icon-button"
            aria-label={`Actions for ${file.path}`}
            onClick={(e) => {
              const paths =
                selected.has(file.path) && selected.size > 1
                  ? Array.from(selected)
                  : [file.path];
              p.onMenu(e, file.path, paths);
            }}
          >
            <MoreHorizontal size={14} />
          </button>
        </div>
      </div>
    );
  }
  return (
    <>
      <div className="section-label">
        <span>FILES</span>
        <div className="section-actions">
          <button title="New file" onClick={() => p.onNew(false)}>
            <Plus size={14} />
          </button>
          <button title="New folder" onClick={() => p.onNew(true)}>
            <FolderPlus size={14} />
          </button>
          <button title="Refresh files" onClick={p.onRefresh}>
            <RefreshCw size={12} />
          </button>
        </div>
      </div>
      <div
        className={`file-tree ${treeDropActive ? "file-tree-drop-active" : ""}`}
        role="navigation"
        aria-label="Project files"
        ref={viewport}
        data-virtual={virtual || undefined}
        onScroll={virtual ? () => measure(true) : undefined}
        tabIndex={0}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
            e.preventDefault();
            e.stopPropagation();
            const visible = paths;
            setSelected(new Set(visible));
            return;
          }
          if (e.key === "Escape") {
            setSelected(new Set());
            return;
          }
          if (e.key === "Enter" && e.target === e.currentTarget) {
            const row = rows[paths.indexOf(lastFocused.current ?? p.active)];
            if (row) {
              e.preventDefault();
              openTreeEntry(row.file);
            }
            return;
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            const visible = paths;
            if (!visible.length) return;
            e.preventDefault();
            const focusedPath = (
              e.target as HTMLElement
            ).closest<HTMLButtonElement>(".tree-file")?.dataset.path;
            const currentPath = focusedPath ?? lastFocused.current ?? p.active;
            const idx = visible.indexOf(currentPath);
            let nextIdx = e.key === "ArrowDown" ? idx + 1 : idx - 1;
            if (idx === -1) nextIdx = 0;
            nextIdx = Math.max(0, Math.min(visible.length - 1, nextIdx));
            const nextPath = visible[nextIdx];
            lastFocused.current = nextPath;
            if (virtual && viewport.current) {
              viewport.current.focus({ preventScroll: true });
              const rowTop = nextIdx * treeRowHeight;
              const end =
                viewport.current.scrollTop + viewport.current.clientHeight;
              if (rowTop < viewport.current.scrollTop)
                viewport.current.scrollTop = rowTop;
              else if (rowTop + treeRowHeight > end)
                viewport.current.scrollTop =
                  rowTop + treeRowHeight - viewport.current.clientHeight;
            }
            if (e.shiftKey) {
              setSelected((prev) => new Set([...prev, nextPath]));
            } else {
              setSelected(new Set([nextPath]));
            }
          }
        }}
        onContextMenu={p.onEmptyMenu}
        onDragOver={(e) => {
          dragOver(e, "");
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return;
          setTreeDropActive(false);
          setDropTarget(null);
          clearTimeout(hoverTimer.current);
          hovered.current = null;
        }}
        onDrop={(e) => {
          drop(e, "");
        }}
      >
        <div
          style={
            virtual
              ? { position: "relative", height: rows.length * treeRowHeight }
              : undefined
          }
        >
          {rows
            .slice(start, end)
            .map((row, index) => renderRow(row, start + index))}
          {virtual &&
            draggingIndex >= 0 &&
            (draggingIndex < start || draggingIndex >= end) &&
            renderRow(rows[draggingIndex], draggingIndex)}
        </div>
        {treeDropActive && (
          <div className="tree-drop-hint">
            {dragging ? "Move to project folder" : "Copy to project folder"}
          </div>
        )}
      </div>
      {moveError && <ErrorToast message={moveError} />}
    </>
  );
}
