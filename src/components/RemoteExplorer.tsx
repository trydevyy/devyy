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

import { AnimatePresence } from "motion/react";
import {
  NativeModal,
  ModalHeader,
  ModalActions,
  ModalBody,
} from "./ui/ModalSurface";
import AddDialog from "./ui/AddDialog";
import Empty from "./Empty";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  FolderOpen,
  KeyRound,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  X,
} from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke, listen, native } from "../lib/native";
import { useConfirm } from "./ui/Confirm";
import ActionMenu, { ActionMenuItem } from "./ui/ActionMenu";
import DisclosureSummary from "./ui/DisclosureSummary";
import { DialogToastHost, showError } from "./ui/ErrorToast";
import { toast } from "sonner";
import {
  clearSshSessionAuth,
  registerRemoteOpenHandler,
  removeSshServer,
  setSshServers,
  sshRemoteFolder,
  sshServers,
  sshSessionAuth,
  setSshSessionAuth,
  subscribeSshServers,
  updateSshServer,
  type SshAction,
  type SshAuth,
  type SshAuthMethod,
  type SshAuthOptions,
  type SshServer,
} from "../lib/ssh";
import { requestId } from "../lib/requestId";

interface Connection {
  id: string;
  kind: string;
  label: string;
  localPort: number;
}

const methodLabels: Record<SshAuthMethod, string> = {
  key: "Private key",
  encryptedKey: "Private key with passphrase",
  agent: "SSH agent",
  password: "Password",
};

export default function RemoteExplorer({
  onOpenFolder,
  visible,
  activeServerId,
  onDisconnect,
}: {
  visible: boolean;
  onOpenFolder: (
    path: string,
    label: string,
    serverId: string,
  ) => Promise<boolean>;
  activeServerId?: string;
  onDisconnect: () => Promise<boolean>;
}) {
  const confirm = useConfirm();
  const [servers, setServers] = useState<SshServer[]>(sshServers);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<{
    server?: SshServer;
    action?: SshAction;
  }>();
  const [keyPath, setKeyPath] = useState("");
  const [method, setMethod] = useState<SshAuthMethod>("key");
  // Tracks whether the user chose the sign-in method by hand.
  const methodPicked = useRef(false);
  const authRequest = useRef(0);
  const [detectingAuth, setDetectingAuth] = useState(false);
  const [authOptions, setAuthOptions] = useState<SshAuthOptions>();
  const [trust, setTrust] = useState<{
    server: SshServer;
    action: SshAction;
    auth: SshAuth;
    fingerprint: string;
  }>();
  const [busy, setBusy] = useState<string>();
  const connecting = useRef(false);

  function refresh() {
    if (!native) return;
    void invoke<Connection[]>("remote_list").then(
      (list) => setConnections(Array.isArray(list) ? list : []),
      showError,
    );
  }
  useEffect(() => {
    if (!native) return;
    setServers(sshServers());
    const unsubscribe = subscribeSshServers(() => setServers(sshServers()));
    return () => {
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    if (!native || !visible) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    refresh();
    void listen("devyy-remote-changed", refresh)
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(showError);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [visible]);

  function persist(next: SshServer[]) {
    setSshServers(next);
    setServers(next);
  }

  function startEdit(server?: SshServer, action?: SshAction) {
    setKeyPath(server?.identityFile ?? "");
    setEditor({ server, action });
    setMethod("key");
    methodPicked.current = false;
    setAuthOptions(undefined);
    void detectAuth(server, server?.identityFile ?? "");
  }

  /** Asks the desktop app how it can sign in, so the dialog can explain it. */
  async function detectAuth(
    server?: SshServer,
    identity = keyPath,
    preferKey = false,
  ) {
    const request = ++authRequest.current;
    setDetectingAuth(false);
    if (!native) {
      setAuthOptions(undefined);
      return;
    }
    const form = document.getElementById("devyy-add-dialog-form");
    const field = (name: string) => {
      const input = form?.querySelector<HTMLInputElement>(`[name="${name}"]`);
      return input?.value.trim() ?? "";
    };
    const host = field("host") || server?.host || "";
    const user = field("user") || server?.user || "";
    if (!host || !user) {
      setAuthOptions(undefined);
      return;
    }
    setDetectingAuth(true);
    try {
      const options = await invoke<SshAuthOptions>("ssh_auth_options", {
        host,
        user,
        sshPort: Number(field("sshPort")) || server?.sshPort || 22,
        identityFile: identity || null,
      });
      if (request !== authRequest.current) return;
      // A method the user picked by hand is kept.
      setMethod((current) => {
        if (preferKey && options.identityFile)
          return options.keyEncrypted ? "encryptedKey" : "key";
        return methodPicked.current && options.available.includes(current)
          ? current
          : options.preferred;
      });
      setAuthOptions(options);
      if (!server && options.identityFile) setKeyPath(options.identityFile);
    } catch {
      if (request === authRequest.current) setAuthOptions(undefined);
    } finally {
      if (request === authRequest.current) setDetectingAuth(false);
    }
  }

  function tunnelFor(server: SshServer) {
    return connections.find(
      (row) =>
        row.kind === "ssh" &&
        row.localPort === server.localPort &&
        row.label === `${server.user}@${server.host}`,
    );
  }

  async function connect(
    server: SshServer,
    action: SshAction,
    auth: SshAuth = sshSessionAuth(server.id),
  ) {
    if (!native) {
      showError("Open the desktop app to connect to SSH.");
      return;
    }
    if (connecting.current) return;
    connecting.current = true;
    setBusy(server.id);
    try {
      const options = {
        host: server.host,
        user: server.user,
        sshPort: server.sshPort,
        identityFile: server.identityFile,
        ...auth,
      };
      if (action === "open") {
        const path = await invoke<string>("ssh_open_workspace", {
          options,
          remotePath: sshRemoteFolder(server),
          label: server.label,
        });
        if (!(await onOpenFolder(path, server.label, server.id))) {
          await invoke("ssh_release_workspace", { path });
          return;
        }
        const saved = sshServers().find((entry) => entry.id === server.id);
        if (saved && saved.remotePath !== server.remotePath)
          updateSshServer(server.id, { remotePath: server.remotePath });
        toast.success(`Opened ${server.label}`);
      } else {
        const tunnel = tunnelFor(server);
        if (tunnel) {
          await invoke("remote_stop", { id: tunnel.id });
          toast.success("SSH tunnel stopped");
        } else {
          await invoke("ssh_forward", {
            options: {
              ...options,
              localPort: server.localPort,
              remotePort: server.remotePort,
            },
          });
          toast.success(`Listening on localhost:${server.localPort}`);
        }
        refresh();
      }
      setSshSessionAuth(server.id, {
        password: auth.password,
        passphrase: auth.passphrase,
      });
      setEditor(undefined);
      setTrust(undefined);
    } catch (cause) {
      const error = String(cause);
      if (error.startsWith("SSH_HOST_KEY:")) {
        setEditor(undefined);
        setTrust({
          server,
          action,
          auth,
          fingerprint: error.slice("SSH_HOST_KEY:".length),
        });
      } else if (error.startsWith("SSH_FOLDER:") && action === "open") {
        void confirm({
          title: "SSH project folder unavailable",
          description: error.slice("SSH_FOLDER:".length),
          confirmLabel: "Open home folder",
        }).then((accepted) => {
          if (accepted)
            void connect({ ...server, remotePath: "~" }, action, auth);
        });
      } else if (error.startsWith("SSH_AUTH:")) {
        setTrust(undefined);
        const detail = error.slice("SSH_AUTH:".length);
        if (editor?.action) {
          // The dialog is already open. The user can pick another method and
          // try again without retyping the host.
          showError(detail);
        } else {
          // The saved credentials did not work. Reopen the sign-in dialog so
          // the user can adjust the method instead of guessing.
          startEdit(server, action);
          showError(detail);
        }
      } else {
        showError(cause);
      }
    } finally {
      connecting.current = false;
      setBusy(undefined);
    }
  }

  // The workbench opens remote workspaces from the folder history and from the
  // explorer context menu. Both go through this handler so the saved
  // credentials stay in one place.
  const connectRef = useRef(connect);
  connectRef.current = connect;
  useEffect(
    () =>
      registerRemoteOpenHandler(async ({ serverId, remotePath }) => {
        const server = sshServers().find((entry) => entry.id === serverId);
        if (!server) return false;
        const target = remotePath ? { ...server, remotePath } : server;
        await connectRef.current(target, "open");
        return true;
      }),
    [],
  );

  async function toggleWorkspace(server: SshServer) {
    if (activeServerId !== server.id) {
      await connect(server, "open");
      return;
    }
    setBusy(server.id);
    try {
      if (await onDisconnect())
        toast.success(`Disconnected from ${server.label}`);
    } finally {
      setBusy(undefined);
    }
  }

  async function removeServer(server: SshServer) {
    if (
      !(await confirm({
        title: `Remove ${server.label}?`,
        description: "Remove this server from the saved list.",
        confirmLabel: "Remove",
        danger: true,
      }))
    )
      return;
    setBusy(server.id);
    try {
      if (activeServerId === server.id && !(await onDisconnect())) return;
      const tunnel = tunnelFor(server);
      if (tunnel) await invoke("remote_stop", { id: tunnel.id });
      removeSshServer(server.id);
    } catch (cause) {
      showError(cause);
    } finally {
      setBusy(undefined);
    }
  }

  function submit(form: HTMLFormElement) {
    if (!editor) return;
    const values = new FormData(form);
    const text = (key: string) => String(values.get(key) ?? "").trim();
    const previous = editor.server;
    const server: SshServer = {
      id: previous?.id ?? requestId(),
      label: text("label") || `${text("user")}@${text("host")}`,
      host: text("host"),
      user: text("user"),
      remotePath: text("folder") || "~",
      sshPort: Number(text("sshPort")) || 22,
      localPort: Number(text("localPort")) || 3000,
      remotePort: Number(text("remotePort")) || 3000,
      identityFile: keyPath || undefined,
    };
    if (editor.action && previous) {
      void connect(
        { ...previous, identityFile: server.identityFile },
        editor.action,
        {
          password: String(values.get("password") ?? "") || undefined,
          passphrase: String(values.get("passphrase") ?? "") || undefined,
        },
      );
      return;
    }
    if (!server.host || !server.user) {
      showError("Enter the hostname and SSH username.");
      return;
    }
    clearSshSessionAuth(server.id);
    persist(
      previous
        ? servers.map((item) => (item.id === server.id ? server : item))
        : [...servers, server],
    );
    setEditor(undefined);
  }

  const filtered = servers.filter((server) =>
    `${server.label} ${server.user}@${server.host}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const signingIn = !!editor?.action;
  const methods =
    authOptions?.available ?? (["key", "encryptedKey", "password"] as const);
  const signInMethods = methods.some(
    (option) => option === "key" || option === "encryptedKey",
  )
    ? methods
    : [...methods, "key" as const];
  const usingKey = method === "key" || method === "encryptedKey";
  const displayKeyPath =
    keyPath || (signingIn ? authOptions?.identityFile : "") || "";
  return (
    <section className="ssh-explorer" aria-label="SSH servers">
      {!!servers.length && (
        <div className="ssh-toolbar">
          <label className="ssh-filter">
            <Search size={14} />
            <input
              aria-label="Filter SSH servers"
              placeholder="Filter SSH servers"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <button
            className="icon-button"
            title="Add SSH server"
            aria-label="Add SSH server"
            onClick={() => startEdit()}
          >
            <Plus size={15} />
          </button>
          <button
            className="icon-button"
            title="Refresh SSH tunnels"
            aria-label="Refresh SSH tunnels"
            onClick={refresh}
          >
            <RefreshCw size={13} />
          </button>
        </div>
      )}
      {!servers.length ? (
        <Empty
          icon={<Server size={28} />}
          title="No SSH hosts"
          text="Add a host to browse its files and open a remote workspace over SSH."
          actionLabel="Add host"
          actionIcon={<Plus size={13} />}
          action={() => startEdit()}
        />
      ) : !filtered.length ? (
        <p className="ssh-empty">No matching servers.</p>
      ) : (
        <ul className="ssh-list">
          {filtered.map((server) => {
            const connected = activeServerId === server.id;
            return (
              <li key={server.id}>
                <button
                  className="ssh-server-link"
                  aria-pressed={connected}
                  aria-busy={busy === server.id}
                  disabled={!!busy}
                  onClick={() => void toggleWorkspace(server)}
                  title={`${connected ? "Disconnect from" : "Connect to"} ${server.user}@${server.host} (${server.remotePath})`}
                >
                  <Server size={15} />
                  <span>
                    <strong>{server.label}</strong>
                  </span>
                  {connected ? (
                    <span className="ssh-connected-dot" aria-hidden="true" />
                  ) : (
                    <FolderOpen size={13} />
                  )}
                </button>
                <ActionMenu label={`Actions for ${server.label}`}>
                  <ActionMenuItem
                    disabled={!!busy}
                    onClick={() => void toggleWorkspace(server)}
                  >
                    {connected ? <X size={13} /> : <FolderOpen size={13} />}
                    {connected ? "Disconnect" : "Open workspace"}
                  </ActionMenuItem>
                  <ActionMenuItem
                    disabled={!!busy}
                    onClick={() => startEdit(server, "open")}
                  >
                    <KeyRound size={13} /> Sign in
                  </ActionMenuItem>
                  <ActionMenuItem
                    disabled={!!busy}
                    onClick={() => void connect(server, "tunnel")}
                  >
                    <Radio size={13} />{" "}
                    {tunnelFor(server) ? "Stop tunnel" : "Start tunnel"}
                  </ActionMenuItem>
                  <ActionMenuItem
                    disabled={!!busy}
                    onClick={() => startEdit(server)}
                  >
                    Edit
                  </ActionMenuItem>
                  <ActionMenuItem
                    danger
                    disabled={!!busy}
                    onClick={() => void removeServer(server)}
                  >
                    Remove
                  </ActionMenuItem>
                </ActionMenu>
              </li>
            );
          })}
        </ul>
      )}
      <AddDialog
        open={!!editor}
        layout={editor?.action ? "connection" : "server"}
        title={
          editor?.action
            ? "Sign in to SSH"
            : editor?.server
              ? "Edit SSH server"
              : "Add SSH server"
        }
        description={
          editor?.action
            ? `${editor.server?.user}@${editor.server?.host}`
            : "Connect to a server over SSH. Devyy remembers the target and the folder it opens."
        }
        icon={editor?.action ? undefined : <Server size={17} />}
        toastHost="ssh-form"
        busy={!!busy}
        submitDisabled={signingIn && detectingAuth}
        onClose={() => setEditor(undefined)}
        onSubmit={(form) => submit(form)}
        submitLabel={editor?.action ? "Connect" : "Save server"}
      >
        {editor && (
          <>
            {editor.action ? (
              detectingAuth ? (
                <p className="ssh-auth-note" role="status">
                  Checking sign-in methods…
                </p>
              ) : (
                <>
                  <fieldset className="ssh-auth-methods">
                    <legend>Authentication</legend>
                    {signInMethods.map((option) => (
                      <label key={option}>
                        <input
                          type="radio"
                          name="sshAuthMethod"
                          value={option}
                          checked={method === option}
                          onChange={() => {
                            methodPicked.current = true;
                            setMethod(option);
                          }}
                        />
                        {methodLabels[option]}
                      </label>
                    ))}
                  </fieldset>
                  {(method === "password" || method === "encryptedKey") && (
                    <div className="devyy-modal-fields ssh-credential-field">
                      <label key={method}>
                        {method === "password"
                          ? "Account password"
                          : "Key passphrase"}
                        <input
                          type="password"
                          name={
                            method === "password" ? "password" : "passphrase"
                          }
                          autoComplete={
                            method === "password" ? "current-password" : "off"
                          }
                          required
                        />
                      </label>
                    </div>
                  )}
                </>
              )
            ) : (
              <>
                <h3 className="service-form-section">Server details</h3>
                <div className="devyy-modal-fields ssh-server-fields">
                  <label>
                    Host
                    <input
                      name="host"
                      autoFocus
                      required
                      defaultValue={editor.server?.host}
                      placeholder="server.example.com"
                      onBlur={() => void detectAuth(editor.server)}
                    />
                  </label>
                  <label>
                    Username
                    <input
                      name="user"
                      required
                      defaultValue={editor.server?.user}
                      onBlur={() => void detectAuth(editor.server)}
                    />
                  </label>
                  <label>
                    Project folder
                    <input
                      name="folder"
                      defaultValue={editor.server?.remotePath ?? "~"}
                      placeholder="~"
                    />
                  </label>
                  <label>
                    SSH port
                    <input
                      name="sshPort"
                      type="number"
                      min={1}
                      max={65535}
                      defaultValue={editor.server?.sshPort ?? 22}
                      required
                    />
                  </label>
                  <label>
                    Display name
                    <input
                      name="label"
                      defaultValue={editor.server?.label}
                      placeholder="Optional"
                    />
                  </label>
                </div>
                {authOptions && (
                  <p className="ssh-auth-note ssh-auth-note-inline">
                    {authOptions.summary}
                  </p>
                )}
              </>
            )}
            {(!signingIn || (!detectingAuth && usingKey)) && (
              <div className="ssh-key-setting">
                <strong>Key file</strong>
                <span title={displayKeyPath}>
                  {displayKeyPath.replace(/.*[/\\]/, "") || "Default SSH keys"}
                </span>
                <button
                  type="button"
                  className="setting-action"
                  onClick={() =>
                    void open({
                      title: "Choose a private SSH key",
                      multiple: false,
                    }).then((path) => {
                      if (typeof path === "string") {
                        setKeyPath(path);
                        methodPicked.current = false;
                        void detectAuth(editor.server, path, true);
                      }
                    }, showError)
                  }
                >
                  Choose key
                </button>
                {keyPath && (
                  <button
                    type="button"
                    className="setting-action"
                    onClick={() => {
                      setKeyPath("");
                      void detectAuth(editor.server, "");
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
            )}
            {!editor.action && (
              <details className="workbench-exclusions">
                <DisclosureSummary>Tunnel ports</DisclosureSummary>
                <div className="devyy-modal-fields">
                  <label>
                    Local port
                    <input
                      name="localPort"
                      type="number"
                      min={1}
                      max={65535}
                      defaultValue={editor.server?.localPort ?? 3000}
                      required
                    />
                  </label>
                  <label>
                    Remote port
                    <input
                      name="remotePort"
                      type="number"
                      min={1}
                      max={65535}
                      defaultValue={editor.server?.remotePort ?? 3000}
                      required
                    />
                  </label>
                </div>
              </details>
            )}
          </>
        )}
      </AddDialog>
      {createPortal(
        <AnimatePresence>
          {trust && (
            <NativeModal
              className="devyy-modal-form compact-dialog compact-dialog-form"
              aria-labelledby="ssh-trust-title"
              onCancel={(event) => {
                event.preventDefault();
                if (!busy) setTrust(undefined);
              }}
            >
              <ModalHeader
                id="ssh-trust-title"
                title="Verify the SSH server"
                description={`Compare this fingerprint with the one from ${trust.server.host} before connecting.`}
                busy={!!busy}
                onClose={() => setTrust(undefined)}
              />
              <ModalBody className="compact-dialog-content">
                <code className="ssh-fingerprint">{trust.fingerprint}</code>
              </ModalBody>
              <ModalActions>
                <button
                  className="button"
                  disabled={!!busy}
                  onClick={() => setTrust(undefined)}
                >
                  Cancel
                </button>
                <button
                  className="button primary"
                  disabled={!!busy}
                  onClick={() =>
                    void connect(trust.server, trust.action, {
                      ...trust.auth,
                      fingerprint: trust.fingerprint,
                    })
                  }
                >
                  Trust and connect
                </button>
              </ModalActions>
              <DialogToastHost id="ssh-trust" />
            </NativeModal>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </section>
  );
}
