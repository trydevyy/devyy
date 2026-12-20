# Changelog

## v0.6.0 (in development)

### Extension compatibility

- The extension host accepts component-based URI constructors used by extensions such as GitLens and handles custom schemes, Windows drive letters, and UNC paths.
- Extensions can read nested configuration groups such as `errorLens` through the root configuration. Devyy applies contributed configuration defaults and merges object-valued settings with saved overrides.
- Devyy checks discovered Node.js installations before launching the extension host, tries the next installation if a runtime cannot start, and reports loader errors if none work.
- Unexpected Node.js exits include the extension name in host output when the process can identify which extension was running.
- Extensions receive editor-option and split-column change events. Windows document URIs resolve to the same editor across tabs, viewport updates, saves, and language requests.
- Local Explorer creates, renames, and deletes emit workspace file lifecycle events for extensions. Renaming a file to match a project marker also rechecks extension activation.
- Extensions can participate in manual and automatic text document saves with `onWillSaveTextDocument`. Their asynchronous edits run in order within a shared time budget and are skipped if the buffer changes while they are pending.
- Document change events carry individual edit ranges, including multi-cursor edits, and identify undo and redo. Save-state changes emit an event without text edits.
- Extensions receive selection changes with keyboard, mouse, or command reasons when known. Split panes expose tab groups with stable tab handles, and repeated snapshots leave selection, viewport, and tab listeners idle.
- Extension range reveals scroll the intended split pane without moving the caret, changing focus, or opening hidden tabs. All four reveal modes are supported.
- `showTextDocument` reuses existing document objects and returns the editor with its requested selection applied. Opening beside another editor can preserve that editor’s focus.
- `TextEditor.insertSnippet` opens live snippet mode at explicit ranges or at every selection. The workbench handles tab stops, linked placeholders, choices, and transforms.
- Contributed snippets and completion items from extensions and language servers use the same snippet mode. Accepting a snippet and its additional edits, such as imports, takes a single undo step.
- `window.tabGroups` includes extension webview panels and custom editors with typed inputs, stable handles, tab change events, and close support.
- Text comparisons, notebook previews, and notebook comparisons appear in `window.tabGroups` as `TabInputTextDiff`, `TabInputNotebook`, and `TabInputNotebookDiff`. Notebook previews and comparisons use cell content from the extension's registered serializer.
- Edit notebook cell source and save file-backed notebooks through their extension serializer. Extension notebook controllers can run cells and update text, error, JSON, Markdown, sanitized HTML, and raster image outputs.
- Insert code and Markdown cells and move them up or down. Moves preserve the cell document and its outputs. Extensions receive notebook structure events and can apply notebook-only workspace edits to insert, replace, or delete cells.
- Undo and redo notebook structural changes from the notebook toolbar or the Edit commands. Restoring a cell preserves its document and outputs. Undoing back to the saved cell order clears the unsaved indicator when there are no other cell edits.
- Extensions can combine notebook structure changes, cell source edits, and ordinary text edits in one workspace edit. Invalid ranges and stale editor buffers are rejected before changes are applied.
- Notebook workspace edits can also create, rename, or delete separate files. A file operation failure stops the remaining operations and leaves the notebook and text buffers unchanged.
- Workspace edits can create a resource and then edit it, or rename a closed resource and edit it at the destination. This includes text edits and notebook structure changes.
- Workspace edits can rename or delete live text and notebook documents. Renames carry unsaved contents to the destination, and deletions ask before discarding unsaved changes.
- Undo and redo supported extension workspace edits as a group across local files, text buffers, and notebook cells. Devyy checks for external file changes before replaying the group.
- Workspace undo restores deleted open text files and notebooks, including their tabs and unsaved content. Redo checks that neither the restored file nor its live content changed.

## v0.5.0 (2026-12-20)

### Editor and workbench

- The terminal fits rows and columns within its padded panel during resizing and sends PTY resize requests only when the grid changes. Partial rows keep the terminal background when resized.
- Explorer shows folder links as folders and loads their children on demand. This includes SSH links that point inside the workspace.
- Application menu labels follow interface text size on Windows and Linux. macOS menu bar sizing follows system settings.
- Context menus have more room for actions, with quieter borders and clearer grouping.
- The Devyy marks in the main UI and the agent’s active input border follow the selected accent. Muted footer marks retain their text color.
- Language-specific completions now run alongside Devyy suggestions. Language server responses use the active document directly and refresh as you type.
- Source Control renders only nearby staged and working-tree rows in large change lists.
- Branch and submodule lists refresh after Git operations even when the working tree status stays the same.
- Binary and oversized editor files open to a warning with an optional read-only hex viewer. The viewer reads 4 KiB at a time as you scroll.
- Drop ZIP, 7z, TAR, GZIP, Zstandard, BZIP2, XZ, or compressed TAR archives onto Devyy, or choose **File → Open Archive**. An open local project gets a new subfolder. From the welcome screen, Devyy extracts beside the archive and opens the extracted folder.
- The macOS and Linux editor executable supports `--help` and `--version` without opening a window. Desktop launch arguments accept dash-prefixed filenames after `--`.
- Local audio and video previews on macOS and Windows load in bounded byte ranges. Linux and SSH previews stream in bounded buffers, with seeking and support for files over 32 MiB.
- Extension commands that open Settings can filter by extension ID or setting name. A single matching extension opens its controls automatically.
- The editor import screen uses the current stable VS Code mark and sizes imported editor logos consistently.
- Open a separate editor workspace with **File → New Window** or `devyy --new-window PATH`. The two windows run in separate processes.
- Extensions waiting for a project marker can activate when the workbench creates it or an extension applies a file creation or rename.
- Extension labels resolve default `package.nls.json` strings. The host supports generic language activation and activates custom filesystem providers when their URI scheme is first used.
- Extension workspace edits honor overwrite and ignore-existing options when creating files in local and custom filesystems.

- fix: use XDG portal file dialogs on Linux by @SamTheDevDE in https://github.com/trydevyy/devyy/pull/69

### AI providers

- Choose a bundled logo or upload a local PNG, JPEG, or WebP for any AI provider. The logo appears in provider settings, the model picker, and usage.
- Setup and the AI usage, conversation history, skills, and review screens load on demand, reducing the JavaScript loaded at startup.
- Opening Conversation History focuses its search field as soon as the panel loads.

- feat: implement AI agent workspace access and context management by @builtbyjonas

### Devyy Store

- The storefront has a wider layout. The Creator dashboard groups submissions by listing and lets creators start extension and language server updates from an existing listing.
- Moderators can see the published version and earlier revisions with review notes and dates.
- Creators can issue and revoke a 90-day publishing token for a published extension. CI uploads use the same review process as browser submissions.

### Dependency updates

- Bump the development-dependencies group with 6 updates by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/52
- Bump windows-sys from 0.59.0 to 0.61.2 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/51
- Bump json5 from 0.4.1 to 1.3.8 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/50
- Bump tokio-tungstenite from 0.29.0 to 0.30.0 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/49
- Bump the production-dependencies group across 1 directory with 9 updates by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/53
- Bump @tauri-apps/plugin-dialog from 2.8.4 to 2.9.0 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/47
- Bump windows-sys from 0.61.2 to 0.101.0 in /installer/src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/46
- Bump ignore from 0.4.34 to 0.4.35 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/45
- Bump sha2 from 0.11.2 to 0.11.3 in /installer/src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/43
- Bump uuid from 1.29.2 to 1.29.3 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/41
- Bump lucide-react from 1.83.0 to 1.88.0 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/42
- Bump vite from 8.4.0 to 8.4.1 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/44
- Bump @vitejs/plugin-react from 6.3.0 to 6.3.1 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/38
- Bump @tauri-apps/api from 2.12.5 to 2.13.0 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/39
- Bump zip from 9.8.2 to 9.9.0 in /installer/src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/40
- Bump russh from 0.65.4 to 0.66.1 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/67
- Bump the development-dependencies group with 3 updates by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/66
- Bump @types/node from 26.6.11 to 26.6.12 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/65
- Bump winreg from 0.55.0 to 0.56.0 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/64
- Bump vite from 8.4.1 to 8.4.2 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/63
- Bump the production-dependencies group with 8 updates by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/62
- Bump motion from 14.14.0 to 15.0.2 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/61
- Bump zip from 9.8.2 to 9.9.0 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/60
- Bump serde_json from 1.0.154 to 1.0.157 in /installer/src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/59
- Bump serde from 1.0.229 to 1.0.230 in /installer/src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/57
- Bump chrono from 0.4.45 to 0.4.46 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/56
- Bump @playwright/test from 1.65.1 to 1.66.0 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/55
- Bump windows-sys from 0.61.2 to 0.101.0 in /src-tauri by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/54
- chore(deps-dev): bump @tauri-apps/cli from 2.12.6 to 2.13.0 in /installer by @dependabot[bot] in https://github.com/trydevyy/devyy/pull/58

### New Contributors

- @SamTheDevDE made their first contribution in https://github.com/trydevyy/devyy/pull/69

## v0.4.0

### Workspace and remote development

- SSH setup distinguishes key authentication from password authentication and explains when a key passphrase is needed. Set a remote folder as the project root from Explorer and reopen SSH projects from recent folders.
- Redesigned the SSH connection, port forwarding, and settings import flows.
- Terminal panels keep their theme background while resizing. On Windows, the workbench fills the webview client area, and **View → Toggle Full Screen** (F11) enters full screen.
- Removed the Devyy system tray and menu bar status icon.
- Open recent SSH projects directly from history. Devyy prompts for credentials when authentication fails.
- SSH directory scans pipeline multiple requests, and connection setup reuses its SSH agent lookup.
- File actions and more settings buttons show a dimmed progress animation while work is pending.
- SSH opens the project root first and offers to open the server home folder if the configured project folder is missing.

### Accounts

- Devyy Auth supports sign-in through a configured external OpenID Connect provider.
- After approving the editor, return to your account from the authorization page.

### AI assistant

- Chat has a redesigned composer and an activity timeline with expandable live command output. Multi-file changes are grouped for review.
- Agent Mode supports shell commands when workspace permissions allow them. The agent can compact long conversations and recover from some provider failures and output limits.
- Provider control tags are filtered from visible chat, and streaming responses use the progressive reveal again.

### Extensions and the Devyy Store

- Installed extensions appear with their icons in Settings. Each extension gets its own settings page with readable labels, and settings changes reach the extension host.
- The Devyy Discord Presence extension supports Devyy and VS Code, with activity for local projects, remote projects, and the welcome screen.
- The Devyy Store supports publishing extensions, themes, and language servers through the Creator dashboard. Review a listing preview before submitting. VSIX icons appear automatically, and the editor prioritizes Devyy Store listings.
- Store staff can inspect submissions and resolve reports. Admins can update published listing details, track database storage, and suspend Store contributions or Devyy sign-in with an audit history.

## v0.3.6

- Redesigned the in-app update overlay UI and improved `DevyyLogo` component props.
- Formatted `grid-template-columns` styling in the palette chrome.
- Updated frontend and Rust dependencies across the editor and installer.

## v0.3.5

- The AI sidebar closes even after an interrupted drag. Linux and Windows handle dropped folders and files through the desktop open flow, and Explorer moves selected files together.
- Source Control pages large change lists and keeps staging and diff actions available on each page. Split diffs scroll both file versions together.
- Linux AppImages refresh the Store link handler when launched and use system libraries for npm and other external commands.
- Folder chevrons change direction without wobbling.
- Antigravity sign-in resolves the `agy` CLI and opens its terminal login flow.
- The language-server Store marks configured entries and offers updates when the catalog version changes.
- Terminal input stays ordered, and an interrupted PTY read no longer ends the session.
- Windows uses a native window frame for Mica and falls back to a solid theme background if the effect is unavailable.

## v0.3.0

Devyy starts and scrolls more smoothly, with a redesigned Settings and setup experience, clearer AI usage, and verified in-app updates.

### Editing and workspace

- Open large projects with less startup work. The file tree and editor render more smoothly during fast scrolling, and catalog data is cached locally to reduce repeated loading.
- Start editing as soon as a file loads. Language servers can start while debugger cleanup, workspace scans, and general extension activation run in the background.
- Batch extension status updates and give typing priority over progress rendering. On macOS and Linux, language servers and the extension host run at lower CPU priority than the editor.
- Create files or folders with nested paths in one step. The file tree dims Git-ignored entries and uses Material file icons in light themes.
- Detect syntax from recognizable file contents when the filename gives no language hint. Added highlighting for 14 languages and formats, including Terraform, Zig, GraphQL, and Mermaid. Code blocks in AI chat, Markdown previews, and editor hover cards now share the editor’s syntax colors.
- Find pull and push actions in the redesigned Source Control panel, including for submodules.
- Source Control fits narrow sidebars, and long branch names truncate to fit the title bar and status bar.
- On Linux, mouse-wheel steps track how quickly you turn the wheel, including at custom interface zoom. Scrolling settles quickly when input stops.

### Settings and setup

- Settings and first-run setup share a sidebar layout. The redesigned Git & GitHub page puts connection status, sign-in, and missing-tool downloads up front, with separate sections for the commit author and repository tools.
- Settings keeps the same dialog open as the loading placeholders give way to preferences.
- Settings pages slide in the direction of the selected category and sharpen as they settle. The transition follows reduced-motion preferences.
- Dialogs share consistent enter and exit animations and support outside-click dismissal when idle. File search and the command palette have a centered search field and cleaner results.
- Menu transparency adjusts menus and dialog surfaces. Glass softness blurs behind dialogs and context menus. On Linux, the backdrop blur eases in and out while the editor keeps its transparency, and the frame edge blends into the surrounding backdrop.
- Improved confirmation button contrast and fixed flashing settings switches.
- Empty terminal, problems, output, ports, and SSH panels use a consistent layout and show the relevant next action.
- Custom theme artwork applies to the OS dock or taskbar. The workbench keeps the Devyy mark, and macOS gets a shaped Dock icon from opaque artwork.

### AI

- Providers start disabled on fresh installs. ChatGPT sign-in uses Codex, and OpenAI API keys have their own connection.
- AI Usage filters to configured providers and includes daily cost and token charts, plan limits where available, and an Antigravity quota view.
- Redeem banked Codex resets in AI Usage or open Claude’s Usage settings to redeem an eligible Claude reset.
- Cost estimates refresh against published OpenAI, Anthropic, and Gemini rates. OpenRouter uses reported charges, and API-equivalent estimates are labeled separately from reported costs.
- The agent composer wraps long prompts and scrolls vertically when it reaches its maximum height.

### Desktop updates and releases

- Devyy defaults to 100% interface zoom and uses the webview's default text rendering on Windows and Linux. Saved zoom preferences are preserved.
- Linux supports window vibrancy and uses compositor blur where available. Turning vibrancy off restores solid theme colors.
- AI provider logos and account avatars render more clearly on Linux. Provider logos keep their intended size in AI Usage.
- Native hover tooltips from the webview are disabled across Linux, Windows, and macOS.
- Devyy can download, verify, and apply supported desktop updates, then restart. The updater checks platform-specific SHA-256 manifests when the combined manifest lacks the asset.
- Linux downloads use the editor AppImage directly, with Debian packages also available. Windows keeps its custom installer, and macOS uses a drag-to-Applications disk image.
- Desktop CI scopes checks to changed files and reuses Rust dependencies. Release tests run alongside packaging and still gate publication. Intel macOS packages are built on Apple silicon and checked for the correct architecture.
- Installer browser tests start without generated release notices, including on clean CI runners.
- Linux AppImages launch the Node extension host with system libraries, fixing startup failures that prevented extensions such as rust-analyzer from activating.

### Dependency security

- The editor and installer require ZIP 9.0.5 or newer within the 9.x series. Extension installation now handles invalid archive entry names with the ZIP 9 API.
- Backported the GLib variant-string iterator fix from 0.20 to the GTK 3-compatible GLib 0.18 used by the Linux desktop builds. Removed the unused `jsonwebtoken` dependency.

## v0.1.0

First public release of Devyy, a desktop workspace for editing, running, and shipping code.

- Open local projects, split editors, search across files, and preview Markdown and images.
- Run independent terminal sessions, use supported debug adapters, and connect to SSH workspaces with port forwarding.
- Stage changes, inspect diffs and commit history, and manage Git branches and submodules.
- Install extensions from Open VSX or VSIX files. Devyy implements a subset of the VS Code extension API, so compatibility varies by extension.
- Configure AI providers, attach selected workspace context, and review proposed edits before applying them. AI code completion is opt-in.
- Customize themes, shortcuts, and layout. Start in guest mode or import supported settings.
- Review and approve diagnostic reports before sending them in builds configured for crash reporting.
- GitHub Actions builds Windows x86, x64, and ARM64 and Linux glibc x64 and ARM64. Maintainers can build and add Intel and Apple silicon macOS assets locally. Release assets include installers, editor downloads, and SHA-256 checksums.
- Browser development and public CI can run without HIT access. Native source builds use the private HIT submodule.
