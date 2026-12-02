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
 * A small Discord Rich Presence client.
 *
 * Discord exposes a local IPC socket that speaks a simple framed JSON
 * protocol. Talking to it directly keeps the extension dependency free, so it
 * installs cleanly everywhere.
 */

const { randomUUID } = require("node:crypto");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const OPCODE = {
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4,
};

const HEADER_SIZE = 8;

function socketCandidates() {
  if (process.platform === "win32") {
    const candidates = [];
    for (let index = 0; index < 10; index++)
      candidates.push(`\\\\?\\pipe\\discord-ipc-${index}`);
    return candidates;
  }
  const roots = [
    process.env.XDG_RUNTIME_DIR,
    process.env.TMPDIR,
    os.tmpdir(),
    "/tmp",
    process.env.XDG_RUNTIME_DIR &&
      path.join(process.env.XDG_RUNTIME_DIR, "app/com.discordapp.Discord"),
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    for (let index = 0; index < 10; index++)
      candidates.push(path.join(root, `discord-ipc-${index}`));
  }
  return candidates;
}

class DiscordClient {
  constructor(options = {}) {
    this.clientId = options.clientId;
    this.onActivity = options.onActivity || (() => {});
    this.onPublished = options.onPublished || (() => {});
    this.onClose = options.onClose || (() => {});
    this.onUnavailable = options.onUnavailable || (() => {});
    this.onError = options.onError || (() => {});
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.connected = false;
    this.closed = false;
    this.pingTimer = null;
    this.retry = null;
    this.attempts = 0;
    this.activity = null;
  }

  connect() {
    if (this.socket || this.closed) return;
    const candidates = socketCandidates();
    this.tryNext(candidates, 0);
  }

  tryNext(candidates, index) {
    if (this.closed) return;
    if (index >= candidates.length) {
      this.onUnavailable();
      this.scheduleRetry();
      return;
    }
    const target = candidates[index];
    const socket = net.connect(target);
    this.socket = socket;
    let opened = false;
    socket.on("connect", () => {
      opened = true;
      this.buffer = Buffer.alloc(0);
      socket.setTimeout(5000, () => {
        if (!this.connected) socket.destroy();
      });
      this.handshake();
    });
    socket.on("error", (error) => {
      if (opened) this.onError(error);
      socket.destroy();
    });
    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = null;
        this.connected = false;
      }
      clearInterval(this.pingTimer);
      if (this.closed) return;
      if (!opened) {
        this.tryNext(candidates, index + 1);
        return;
      }
      this.onClose();
      this.scheduleRetry();
    });
    socket.on("data", (chunk) => this.receive(chunk));
  }

  handshake() {
    this.send(OPCODE.HANDSHAKE, {
      v: 1,
      client_id: this.clientId,
    });
  }

  scheduleRetry() {
    if (this.closed || this.retry) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.attempts, 5));
    this.attempts += 1;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect();
    }, delay);
    if (typeof this.retry.unref === "function") this.retry.unref();
  }

  send(opcode, payload) {
    if (!this.socket) return false;
    const body = Buffer.from(
      typeof payload === "string" ? payload : JSON.stringify(payload),
      "utf8",
    );
    const header = Buffer.alloc(HEADER_SIZE);
    header.writeUInt32LE(opcode, 0);
    header.writeUInt32LE(body.length, 4);
    try {
      this.socket.write(Buffer.concat([header, body]));
      return true;
    } catch {
      return false;
    }
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= HEADER_SIZE) {
      const opcode = this.buffer.readUInt32LE(0);
      const length = this.buffer.readUInt32LE(4);
      if (length > 1024 * 1024) {
        this.socket?.destroy();
        return;
      }
      if (this.buffer.length < HEADER_SIZE + length) break;
      const body = this.buffer.subarray(HEADER_SIZE, HEADER_SIZE + length);
      this.buffer = this.buffer.subarray(HEADER_SIZE + length);
      this.handle(opcode, body);
    }
  }

  handle(opcode, body) {
    if (opcode === OPCODE.CLOSE) {
      this.socket?.destroy();
      return;
    }
    if (opcode === OPCODE.PING) {
      this.send(OPCODE.PONG, body.toString("utf8"));
      return;
    }
    if (opcode === OPCODE.PONG) {
      this.startPing();
      return;
    }
    let value;
    try {
      value = JSON.parse(body.toString("utf8"));
    } catch {
      return;
    }
    if (value.evt === "READY") {
      this.connected = true;
      this.socket?.setTimeout?.(0);
      this.attempts = 0;
      this.startPing();
      if (this.activity) this.setActivity(this.activity);
      this.onActivity();
      return;
    }
    if (value.cmd === "SET_ACTIVITY" && value.evt !== "ERROR" && value.data)
      this.onPublished();
    if (value.evt === "ERROR") {
      const message =
        value.data?.message ||
        value.data?.code ||
        "Discord rejected the request";
      this.onError(new Error(String(message)));
    }
  }

  startPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.send(OPCODE.PING, ""), 30000);
    if (typeof this.pingTimer.unref === "function") this.pingTimer.unref();
  }

  setActivity(activity) {
    this.activity = activity;
    if (!this.connected) return false;
    const payload = {
      cmd: "SET_ACTIVITY",
      args: {
        pid: process.pid,
        activity,
      },
      nonce: randomUUID(),
    };
    return this.send(OPCODE.FRAME, payload);
  }

  clearActivity() {
    this.activity = null;
    if (!this.connected) return false;
    return this.send(OPCODE.FRAME, {
      cmd: "SET_ACTIVITY",
      args: { pid: process.pid, activity: null },
      nonce: randomUUID(),
    });
  }

  destroy() {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.retry);
    this.retry = null;
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
  }
}

module.exports = { DiscordClient };
