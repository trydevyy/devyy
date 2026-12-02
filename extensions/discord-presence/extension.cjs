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

const vscode = require("vscode");
const { DiscordClient } = require("./discord.cjs");
const { KNOWN_EXTENSIONS, KNOWN_LANGUAGES } = require("./file-icons.json");
const assets =
  "https://raw.githubusercontent.com/iCrawl/discord-vscode/6d5fb18969e1dba1e64f86d7fb758896aed1f1b3/assets/icons/";
const logo =
  "https://cdn.discordapp.com/app-icons/1577590917735387216/bb2c79f4f9879a9b52467097ae085108.png?size=256";
const languageIcons = new Map(
  KNOWN_LANGUAGES.map(({ language, image }) => [language, image]),
);
const fileIcons = Object.entries(KNOWN_EXTENSIONS).map(([pattern, value]) => {
  const match = /^\/(.*)\/([gimy]+)$/.exec(pattern);
  return [
    match ? new RegExp(match[1], match[2].replace(/[gy]/g, "")) : pattern,
    value.image ?? value,
  ];
});
const startedAt = Date.now();
function assetFor(filename, language) {
  const entry =
    filename &&
    fileIcons.find(([pattern]) =>
      typeof pattern === "string"
        ? filename.endsWith(pattern)
        : pattern.test(filename),
    );
  return entry?.[1] || languageIcons.get(language) || "text";
}

/** The application name shown in the presence. */
function editorName() {
  // Devyy exposes itself through the same API surface as VS Code. The
  // application name is the most reliable hint.
  const name = vscode.env?.appName;
  if (typeof name === "string" && name.trim()) return name.trim();
  return "Code";
}

let client;
let status;
let timer;
let enabled = true;

function configuration() {
  return vscode.workspace.getConfiguration("discordPresence");
}

function workspaceName() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length) {
    if (folders.length === 1)
      return folders[0].name || folders[0].uri.fsPath.split(/[\\/]/).pop();
    return `${folders.length} folders`;
  }
  const name = vscode.workspace.name;
  return typeof name === "string" && name.trim() ? name.trim() : "";
}

function fileName() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return "";
  const document = editor.document;
  if (!document || !["file", "vscode-remote"].includes(document.uri.scheme))
    return "";
  const name = document.fileName.split(/[\\/]/).pop();
  return name || "";
}

function languageName() {
  const editor = vscode.window.activeTextEditor;
  const language = editor?.document?.languageId;
  return typeof language === "string" ? language : "";
}

/** Builds the activity payload from the current editor state. */
function buildActivity() {
  const config = configuration();
  const file = config.get("showFileName", true) ? fileName() : "";
  const language = languageName();
  const workspace = workspaceName();
  const remote = Boolean(vscode.env.remoteName);
  const title = editorName();
  const activity = {
    details: (file
      ? `Editing ${file}`
      : workspace
        ? "In the workspace"
        : "On the welcome screen"
    ).slice(0, 128),
    state:
      config.get("showWorkspaceName", true) && workspace
        ? `${remote ? "Remote workspace" : "Workspace"}: ${workspace}`.slice(
            0,
            128,
          )
        : remote
          ? "Connected remotely"
          : undefined,
    assets: file
      ? {
          large_image: `${assets}${assetFor(file, language)}.png`,
          large_text: language || title,
          small_image: logo,
          small_text: title,
        }
      : { large_image: logo, large_text: title },
    timestamps: config.get("showElapsedTime", true)
      ? { start: startedAt }
      : undefined,
  };
  const custom = (config.get("status", "") || "").trim();
  if (custom) activity.state = custom.slice(0, 128);
  return activity;
}

function update() {
  if (!client || !enabled) return;
  const config = configuration();
  if (!config.get("enable", true)) {
    client.clearActivity();
    return;
  }
  client.setActivity(buildActivity());
}

function scheduleUpdate() {
  clearTimeout(timer);
  timer = setTimeout(update, 250);
}

function setStatus(message, kind) {
  status?.dispose?.();
  status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment?.Left ?? 1,
    100,
  );
  status.text = message;
  status.tooltip = "Discord Presence";
  if (kind === "error")
    status.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.errorBackground",
    );
  status.show();
}

function connect() {
  const configured = configuration().get("clientId", "").trim();
  const clientId = /^\d{17,20}$/.test(configured)
    ? configured
    : "1577590917735387216";
  client?.destroy();
  client = new DiscordClient({
    clientId,
    onActivity: update,
    onUnavailable: () =>
      setStatus("$(broadcast) Discord: waiting for the desktop app"),
    onPublished: () => setStatus("$(broadcast) Discord Presence active"),
    onError: (error) => {
      const message = String(error?.message || error);
      if (/invalid client id|400[0-9]/i.test(message))
        setStatus("$(broadcast) Discord: invalid application ID", "error");
      else setStatus(`$(broadcast) Discord: ${message.slice(0, 100)}`, "error");
    },
    onClose: () => {
      if (enabled) setStatus("$(broadcast) Discord: reconnecting…");
    },
  });
  client.connect();
  setStatus("$(broadcast) Discord: connecting…");
}
function toggle() {
  enabled = !enabled;
  if (!enabled) {
    client?.clearActivity();
    setStatus("$(broadcast) Discord Presence: off");
    return;
  }
  connect();
  update();
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("discordPresence.toggle", toggle),
    vscode.commands.registerCommand("discordPresence.reconnect", () => {
      client?.destroy();
      client = undefined;
      connect();
      update();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => scheduleUpdate()),
    vscode.workspace.onDidSaveTextDocument(() => scheduleUpdate()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("discordPresence.clientId")) connect();
      else if (event.affectsConfiguration("discordPresence")) scheduleUpdate();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => scheduleUpdate()),
  );
  connect();
  return {
    update,
  };
}

function deactivate() {
  clearTimeout(timer);
  client?.clearActivity();
  client?.destroy();
  client = undefined;
  status?.dispose();
  status = undefined;
}

module.exports = { activate, deactivate };
