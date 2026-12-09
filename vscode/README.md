# Owlr AI

**Watch your coding agent work.** Owlr AI follows Claude Code and Codex live
in VS Code: every file the agent edits opens and is replayed as it changes,
and every prompt becomes one group of changes you can review later.

![Claude Code edits two React components while Owlr AI replays every edit live](https://raw.githubusercontent.com/JJordan0C/owlr-ai/main/docs/demo.gif)

## Features

- **Live replay.** Each edit is typed out in the editor with a caret tagged
  with the agent's name: orange for Claude Code, blue for Codex. Pause it,
  change the speed or skip to the result from the status bar.
- **One prompt, one group.** The **Owlr AI** view in the Explorer files every
  change under its session and prompt, and links each group to the commit
  that contains it.
- **Agent commands you can see.** Agents run their shell commands in a visible
  terminal tab and get the exit code back.
- **Local only.** Agent hooks reach the editor over `127.0.0.1`, authenticated
  with HMAC. Nothing leaves your machine.

## Getting started

1. Install the extension.
2. Run **Owlr AI: Set Up Agents** from the Command Palette, or click
   **Set Up Agents** in the notification. It installs the `owlr` CLI and runs
   its guided setup. Select Claude Code or Codex to install their hooks and skill,
   or Antigravity Desktop to configure its MCP server and file hooks.
3. Open your project, start a new agent session there and ask for a change.

![owlr init finds Claude Code and Codex and installs their hooks](https://raw.githubusercontent.com/JJordan0C/owlr-ai/main/docs/init.gif)

## Requirements

- **Claude Code**, **Codex** (CLI or Desktop), or **Antigravity Desktop** with Gemini.
- **Windows x64**: the CLI ships with the extension.
- **macOS and Linux**: install the CLI from source with
  `cargo install --locked --git https://github.com/JJordan0C/owlr-ai`, then
  run `owlr init` in a terminal.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `owlr.charactersPerSecond` | `30` | Typing speed of the replay. |
| `owlr.maxSecondsPerEdit` | `6` | Longest animation for one edit; long or queued edits speed up. |
| `owlr.structureSnapshots` | `true` | After each prompt, show what it changed in the project structure. |
