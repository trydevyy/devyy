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

import { requestId } from "./requestId";

export interface SshServer {
  id: string;
  label: string;
  host: string;
  user: string;
  sshPort: number;
  localPort: number;
  remotePort: number;
  remotePath: string;
  identityFile?: string;
}

export type SshAuthMethod = "key" | "encryptedKey" | "agent" | "password";

export interface SshAuthOptions {
  host: string;
  user: string;
  sshPort: number;
  preferred: SshAuthMethod;
  available: SshAuthMethod[];
  identityFile?: string;
  keyEncrypted: boolean;
  agentAvailable: boolean;
  agentIdentities: number;
  summary: string;
}

export interface SshAuth {
  password?: string;
  passphrase?: string;
  fingerprint?: string;
}

export type SshAction = "open" | "tunnel";

const storageKey = "devyy.ssh.servers";

const sessionAuth = new Map<string, SshAuth>();

let servers: SshServer[] = [];
let loaded = false;
const listeners = new Set<() => void>();

function normalize(
  row: Partial<SshServer> | null | undefined,
): SshServer | null {
  if (!row || typeof row.host !== "string" || !row.host.trim()) return null;
  const host = row.host.trim();
  const user = (row.user ?? "").trim();
  return {
    id: typeof row.id === "string" && row.id ? row.id : requestId(),
    label:
      (typeof row.label === "string" && row.label.trim()) ||
      `${user || "user"}@${host}`,
    host,
    user,
    sshPort: Number(row.sshPort) || 22,
    localPort: Number(row.localPort) || 3000,
    remotePort: Number(row.remotePort) || 3000,
    remotePath: (typeof row.remotePath === "string" && row.remotePath) || "~",
    identityFile:
      typeof row.identityFile === "string" && row.identityFile
        ? row.identityFile
        : undefined,
  };
}

function read(): SshServer[] {
  try {
    const rows = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(rows)) return [];
    return rows
      .map((row) => normalize(row))
      .filter((row): row is SshServer => !!row);
  } catch {
    return [];
  }
}

function emit() {
  listeners.forEach((listener) => listener());
}

/** The saved SSH targets, shared by the explorer and the workbench. */
export function sshServers(): SshServer[] {
  if (!loaded) {
    servers = read();
    loaded = true;
  }
  return servers;
}

export function subscribeSshServers(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Writes the saved targets and notifies everything that renders them. */
export function setSshServers(next: SshServer[]) {
  servers = next;
  loaded = true;
  try {
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {}
  emit();
}

/** Updates one saved target without disturbing the rest of the list. */
export function updateSshServer(id: string, patch: Partial<SshServer>) {
  const current = sshServers();
  const index = current.findIndex((server) => server.id === id);
  if (index < 0) return;
  const updated = { ...current[index], ...patch };
  setSshServers([
    ...current.slice(0, index),
    updated,
    ...current.slice(index + 1),
  ]);
}

/** Removes a saved target and forgets any credentials cached for it. */
export function removeSshServer(id: string) {
  sessionAuth.delete(id);
  setSshServers(sshServers().filter((server) => server.id !== id));
}

/** Credentials cached for this session only. They are never persisted. */
export function sshSessionAuth(id: string): SshAuth {
  return sessionAuth.get(id) ?? {};
}

export function setSshSessionAuth(id: string, auth: SshAuth) {
  sessionAuth.set(id, {
    password: auth.password,
    passphrase: auth.passphrase,
  });
}

export function clearSshSessionAuth(id: string) {
  sessionAuth.delete(id);
}

/** The folder a target opens on the server, normalised for the SFTP client. */
export function sshRemoteFolder(server: SshServer) {
  const path = server.remotePath.trim();
  if (!path || path === "~") return "";
  return path.replace(/^\/+/, "");
}

/**
 * The Remote Explorer owns the saved credentials, so other surfaces ask it to
 * open a remote workspace instead of reconnecting on their own.
 */
export interface RemoteWorkspaceRequest {
  serverId: string;
  remotePath?: string;
}

type RemoteOpenHandler = (request: RemoteWorkspaceRequest) => Promise<boolean>;

let remoteOpenHandler: RemoteOpenHandler | undefined;

export function registerRemoteOpenHandler(handler: RemoteOpenHandler) {
  remoteOpenHandler = handler;
  return () => {
    if (remoteOpenHandler === handler) remoteOpenHandler = undefined;
  };
}

/** Opens a saved SSH target, optionally at a different folder. */
export async function requestRemoteOpen(
  serverId: string,
  remotePath?: string,
): Promise<boolean> {
  if (!remoteOpenHandler) return false;
  return remoteOpenHandler({ serverId, remotePath });
}
