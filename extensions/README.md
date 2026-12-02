# Devyy extensions

The extensions in this folder can be installed in Devyy. They use the shared VS Code
extension API, so the same package also runs in Visual Studio Code, VSCodium,
Cursor, and Windsurf.

## Discord Presence

Shows what you are working on in your Discord status: the file you have open,
its language, and the folder you have open.

- Works in Devyy and in the VS Code family.
- Sends activity to the local Discord application for display on your profile.
- Ships with a bundled Discord application ID. Set your own in
  `discordPresence.clientId` to use your own application.

See [discord-presence/README.md](discord-presence/README.md) for the details.

## Package an extension

```sh
node scripts/package-extensions.mjs
```

The packages are written to `release-assets/extensions` as `.vsix` files. They
can be published to Open VSX or installed directly.

## Publish to Open VSX

```sh
npx ovsx publish release-assets/extensions/devyy.discord-presence-1.0.0.vsix
```

Publishing needs an Open VSX account and a personal access token.
