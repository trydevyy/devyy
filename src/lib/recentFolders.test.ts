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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readRecentFolders,
  rememberLocalFolder,
  rememberRemoteFolder,
  writeRecentFolders,
} from "./recentFolders";

describe("folder history", () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps local folders and remote workspaces in one list", () => {
    rememberLocalFolder("/work/app");
    rememberRemoteFolder("server-1", "/srv/app", "Build server");
    const entries = readRecentFolders();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      serverId: "server-1",
      remotePath: "/srv/app",
      label: "Build server",
    });
    expect(entries[1]).toMatchObject({ path: "/work/app" });
  });

  it("moves a repeated entry to the front instead of duplicating it", () => {
    rememberLocalFolder("/work/app");
    rememberLocalFolder("/work/lib");
    rememberLocalFolder("/work/app");
    const entries = readRecentFolders();
    expect(entries.map((entry) => entry.path)).toEqual([
      "/work/app",
      "/work/lib",
    ]);
  });

  it("reads the older list format that only stored paths", () => {
    localStorage.setItem("devyy.recent", JSON.stringify(["/work/old"]));
    expect(readRecentFolders()).toEqual([{ path: "/work/old" }]);
  });

  it("keeps the list short", () => {
    for (let index = 0; index < 20; index++)
      rememberLocalFolder(`/work/${index}`);
    expect(readRecentFolders().length).toBeLessThanOrEqual(8);
  });

  it("survives a corrupted entry", () => {
    localStorage.setItem(
      "devyy.recent",
      JSON.stringify([null, 4, { path: "" }, { path: "/work/ok" }]),
    );
    expect(readRecentFolders()).toEqual([{ path: "/work/ok" }]);
  });

  it("writes what it reads back", () => {
    writeRecentFolders([{ path: "/work/app" }]);
    expect(readRecentFolders()).toEqual([{ path: "/work/app" }]);
  });
});
