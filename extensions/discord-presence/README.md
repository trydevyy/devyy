# Discord Presence

Shows what you are working on in your Discord status.

The extension works in Visual Studio Code and its forks (VSCodium, Cursor,
Windsurf) as well as in Devyy, because it only uses the shared extension API.

## What it shows

- The file you are editing and its language.
- The folder or workspace you have open.
- An optional custom status line.
- Elapsed time since the extension started, with an option to hide it.
- A welcome-screen status when no project is open, or a remote workspace label when connected over SSH.

## Setup

Discord talks to extensions over a local socket, and each extension needs a
Discord application ID to identify itself. The bundled ID works out of the box.

To use your own application:

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Open **Rich Presence** for the application.
3. Copy the application ID into the `discordPresence.clientId` setting.

The Discord desktop app must be running for the presence to appear.

## Settings

| Setting                             | Description                                       |
| ----------------------------------- | ------------------------------------------------- |
| `discordPresence.enable`            | Show your current file and project.               |
| `discordPresence.showFileName`      | Include the name of the file you are editing.     |
| `discordPresence.showElapsedTime`   | Show elapsed time since the extension started.    |
| `discordPresence.showWorkspaceName` | Include the name of the open folder.              |
| `discordPresence.clientId`          | Your own Discord application ID.                  |
| `discordPresence.status`            | Optional status line shown next to your activity. |

## Commands

- **Discord: Toggle Discord Presence** turns the presence on and off.
- **Discord: Reconnect to Discord** reconnects after Discord restarts.

## Privacy

The extension sends your selected file and workspace information to the local
Discord app for display on your profile. Discord loads file icons from the
[iCrawl/discord-vscode icon collection](https://github.com/iCrawl/discord-vscode/tree/6d5fb18969e1dba1e64f86d7fb758896aed1f1b3/assets/icons).
You can hide file and workspace names independently.
