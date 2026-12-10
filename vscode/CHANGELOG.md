# Owlr AI changelog

## Unreleased

## 0.1.22 - 2026-12-10

### Added

- Agents can run several `owlr run` commands at once in VS Code. Each agent
  gets up to `owlr.agentTerminals` tabs (3 by default), and further commands
  wait in line instead of failing because the tab is busy. Commands run one
  after another still share the first tab and its shell state.
- Windows Terminal tabs opened by `owlr run --standalone` follow the same rule:
  parallel commands open further tabs, and beyond the limit they wait for a
  free tab. Set the limit with `agentTerminals` in `~/.owlr/preferences.json`.

### Fixed

- Edits replay in the editor that has the edited project open, even when the
  agent session started in another folder. This covers Codex Desktop threads
  and hook events from Claude Code and Codex.
- Commands in the agent terminal no longer stop at an interactive git or gh
  pager waiting for a key. Previously the agent fell back to a separate Windows
  Terminal tab while the editor terminal stayed busy.

## 0.1.21 - 2026-12-09

### Added

- Open **Owlr AI: Show Controls** from the Command Palette or click **Owlr AI**
  in the status bar to switch agents, follow sessions, check the CLI connection
  and toggle editor and terminal watch independently.
- Set a default follow mode for all projects with `owlr.defaultFollow`. Each
  project can override it or switch back with **Use default**.
- The owl in the status bar animates while the extension starts and respects
  the editor's reduced motion setting.

### Changed

- **Send to** now lists destinations in an editor submenu. It detects clients
  in the background and supports adding selected code to the Antigravity IDE chat.
- Choosing a desktop app in **Send to** copies the selection and file ranges
  and briefly confirms the copy without switching windows.
- The **Owlr AI** view in the VS Code Explorer is now called **Last AI Changes**,
  matching Antigravity Desktop.
- On Windows x64, new integrated terminals can use the bundled CLI. Choose
  **Owlr AI: Install CLI Globally** to use it in external terminals too.

## 0.1.20 - 2026-12-09

- Follow a single agent session across folders in a trusted multi-root workspace.
- Connect agents with custom hooks and select them in **Choose Agent to Follow**
  after their first session event.
- Check whether Codex has approved the Owlr hooks for the current folder with
  `owlr status`.

## 0.1.19 - 2026-12-08

- Track Gemini edits by conversation in Antigravity Desktop and replay them
  in Antigravity IDE.
- In **Last AI Changes**, switch between recent projects and open a single
  file or a whole group in Antigravity IDE or VS Code.

## 0.1.18 - 2026-12-08

- Fixed an issue that caused the same Codex edit to replay twice.
