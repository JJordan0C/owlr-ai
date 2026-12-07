import * as vscode from "vscode";
import { names, Provider } from "./follow";
import { localClients } from "./local-clients";

const integrations = [
    { agent: "codex", extension: "openai.chatgpt", command: "chatgpt.addToThread" },
    { agent: "claude-code", extension: "anthropic.claude-code", command: "claude-vscode.insertAtMention" }
] as const;

interface Destination extends vscode.QuickPickItem {
    command?: string;
    terminal?: vscode.Terminal;
}

export function registerSendTo(context: vscode.ExtensionContext) {
    const terminals = new Map<vscode.Terminal, { agent: Provider; execution: vscode.TerminalShellExecution }>();
    context.subscriptions.push(
        vscode.window.onDidStartTerminalShellExecution(({ terminal, execution }) => {
            const match = /^\s*(codex|claude)(?:\.exe)?(?:\s|$)/i.exec(execution.commandLine.value);
            if (match) terminals.set(terminal, { agent: match[1].toLowerCase() === "codex" ? "codex" : "claude-code", execution });
        }),
        vscode.window.onDidEndTerminalShellExecution(({ terminal, execution }) => {
            if (terminals.get(terminal)?.execution === execution) terminals.delete(terminal);
        }),
        vscode.window.onDidCloseTerminal(terminal => terminals.delete(terminal)),
        vscode.commands.registerCommand("owlr.sendTo", async () => {
            try { await send(); }
            catch { void vscode.window.showErrorMessage("Could not prepare the selection for the chosen chat."); }
        })
    );

    async function send() {
        const editor = vscode.window.activeTextEditor;
        if (!vscode.workspace.isTrusted || !editor || editor.document.uri.scheme !== "file") return;
        const ranges = editor.selections.filter(s => !s.isEmpty);
        if (!ranges.length) return;
        const doc = editor.document;
        const version = doc.version;
        const file = vscode.workspace.asRelativePath(doc.uri);
        const text = ranges.map(s => `${file}:${s.start.line + 1}:${s.start.character + 1}–${s.end.line + 1}:${s.end.character + 1}\n${doc.getText(s)}`).join("\n\n");
        const [commands, clients] = await Promise.all([vscode.commands.getCommands(true), localClients()]);
        const choices: Destination[] = [];
        for (const { agent, extension, command } of integrations) {
            const installed = vscode.extensions.getExtension(extension);
            if (!installed) continue;
            const direct = installed.isActive && commands.includes(command) && !doc.isDirty && ranges.length === 1;
            choices.push({ label: names[agent] + " · VS Code", command: direct ? command : undefined,
                description: direct ? "Add to current chat" : "Copy for your open chat" });
        }
        for (const [terminal, { agent }] of terminals) choices.push({
            label: names[agent] + " · CLI", detail: terminal.name, terminal, description: "Copy and focus terminal"
        });
        for (const client of clients) choices.push({
            label: names[client.agent] + " · " + client.kind,
            description: (client.running ? "App open" : "Installed") + " · copy for your open chat"
        });
        if (!choices.length) {
            void vscode.window.showInformationMessage("No local Codex or Claude Code client was found.");
            return;
        }
        const target = await vscode.window.showQuickPick(choices, { title: "Send to…", placeHolder: "Choose the client containing your open chat" });
        if (!target) return;
        if (target.command) {
            const current = editor.selections.filter(s => !s.isEmpty);
            if (editor === vscode.window.activeTextEditor && doc.version === version && current.length === 1 && current[0].isEqual(ranges[0])) {
                try { await vscode.commands.executeCommand(target.command); return; }
                catch { /* The integration may have closed while its picker was open. */ }
            }
        }
        await vscode.env.clipboard.writeText(text);
        if (target.terminal && terminals.has(target.terminal)) target.terminal.show();
        void vscode.window.showInformationMessage(`Selection copied. Paste it into your open ${target.label} chat.`);
    }
}
