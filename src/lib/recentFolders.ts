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

/**
 * The Devyy folder history keeps local folders and SSH workspaces side by
 * side so a remote project shows up in the same "Recent projects" list.
 */
export interface RecentFolder {
  /** A local folder path. */
  path: string;
  /** The saved SSH target this entry belongs to. */
  serverId?: string;
  /** The remote folder on the server. */
  remotePath?: string;
  /** The label shown in the history list. */
  label?: string;
}

const storageKey = "devyy.recent";
const limit = 8;

function normalize(value: unknown): RecentFolder | null {
  if (typeof value === "string") {
    const path = value.trim();
    return path ? { path } : null;
  }
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<RecentFolder>;
  const path = typeof entry.path === "string" ? entry.path.trim() : "";
  if (!path) return null;
  const serverId =
    typeof entry.serverId === "string" && entry.serverId
      ? entry.serverId
      : undefined;
  return {
    path,
    serverId,
    remotePath:
      typeof entry.remotePath === "string" && entry.remotePath
        ? entry.remotePath
        : undefined,
    label:
      typeof entry.label === "string" && entry.label ? entry.label : undefined,
  };
}

export function readRecentFolders(): RecentFolder[] {
  try {
    const stored =
      localStorage.getItem(storageKey) ??
      localStorage.getItem(storageKey.replace(/^devyy\./, "devvy."));
    const parsed = JSON.parse(stored ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalize)
      .filter((entry): entry is RecentFolder => !!entry);
  } catch {
    return [];
  }
}

export function writeRecentFolders(entries: RecentFolder[]) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(entries.slice(0, limit)));
  } catch {}
}

/** Adds a local folder to the history, most recent first. */
export function rememberLocalFolder(path: string) {
  const current = readRecentFolders();
  const next = [
    { path },
    ...current.filter((entry) => entry.path !== path || !!entry.serverId),
  ].slice(0, limit);
  writeRecentFolders(next);
}

/** Adds an SSH workspace to the history, most recent first. */
export function rememberRemoteFolder(
  serverId: string,
  remotePath: string,
  label: string,
) {
  const current = readRecentFolders();
  const next = [
    { path: remotePath, serverId, remotePath, label },
    ...current.filter(
      (entry) =>
        !(entry.serverId === serverId && entry.remotePath === remotePath),
    ),
  ].slice(0, limit);
  writeRecentFolders(next);
}
