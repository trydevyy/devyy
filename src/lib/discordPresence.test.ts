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

import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import path from "node:path";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const extension = path.resolve(
  import.meta.dirname,
  "../../extensions/discord-presence/discord.cjs",
);

describe("Discord presence client", () => {
  it("frames and parses the Discord IPC protocol", () => {
    const { DiscordClient } = require(extension);
    const client = new DiscordClient({ clientId: "1234567890123456789" });
    const sent: { opcode: number; payload: unknown }[] = [];
    client.socket = {
      write: (buffer: Buffer) => {
        sent.push({
          opcode: buffer.readUInt32LE(0),
          payload: JSON.parse(buffer.subarray(8).toString("utf8")),
        });
        return true;
      },
      destroy: () => {},
    };
    client.connected = true;
    client.setActivity({ details: "Editing main.rs" });
    expect(sent).toHaveLength(1);
    expect(sent[0].opcode).toBe(1);
    expect(sent[0].payload).toMatchObject({
      cmd: "SET_ACTIVITY",
      args: { activity: { details: "Editing main.rs" } },
    });
    client.clearActivity();
    expect(sent[1].payload).toMatchObject({ cmd: "SET_ACTIVITY" });
    client.destroy();
  });

  it("sends presence only after Discord acknowledges the handshake", async () => {
    const { DiscordClient } = require(extension);
    const dir = await mkdtemp(path.join(tmpdir(), "devyy-rpc-"));
    const address =
      process.platform === "win32"
        ? String.raw`\\.\pipe\devyy-${randomUUID()}`
        : path.join(dir, "ipc");
    const client = new DiscordClient({ clientId: "1234567890123456789" });
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(address, resolve);
      });
      const received = new Promise((resolve, reject) => {
        const deadline = setTimeout(
          () => reject(new Error("No Discord activity received")),
          1500,
        );
        server.once("connection", (socket) => {
          let buffer = Buffer.alloc(0);
          socket.on("data", (chunk) => {
            buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
            while (buffer.length >= 8) {
              const length = buffer.readUInt32LE(4);
              if (buffer.length < length + 8) return;
              const opcode = buffer.readUInt32LE(0);
              const payload = JSON.parse(
                buffer.subarray(8, 8 + length).toString(),
              );
              buffer = buffer.subarray(8 + length);
              if (opcode === 0) {
                const ready = Buffer.from('{"evt":"READY"}');
                const header = Buffer.alloc(8);
                header.writeUInt32LE(1);
                header.writeUInt32LE(ready.length, 4);
                socket.write(Buffer.concat([header, ready]));
              } else {
                clearTimeout(deadline);
                resolve(payload);
              }
            }
          });
        });
      });
      expect(client.setActivity({ details: "Editing main.rs" })).toBe(false);
      client.tryNext([address], 0);
      await expect(received).resolves.toMatchObject({
        cmd: "SET_ACTIVITY",
        args: { activity: { details: "Editing main.rs" } },
      });
    } finally {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("answers a ping with a pong", () => {
    const { DiscordClient } = require(extension);
    const client = new DiscordClient({ clientId: "1234567890123456789" });
    const sent: number[] = [];
    client.socket = {
      write: (buffer: Buffer) => {
        sent.push(buffer.readUInt32LE(0));
        return true;
      },
      destroy: () => {},
    };
    client.connected = true;
    client.receive(
      Buffer.concat([
        (() => {
          const body = Buffer.from("", "utf8");
          const header = Buffer.alloc(8);
          header.writeUInt32LE(3, 0);
          header.writeUInt32LE(body.length, 4);
          return Buffer.concat([header, body]);
        })(),
      ]),
    );
    expect(sent).toContain(4);
    client.destroy();
  });
});
