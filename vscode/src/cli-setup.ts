import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { bundledInstaller, installedCli, resolveCli } from "./cli";

function updateTerminalPath(context: vscode.ExtensionContext) {
    const env = context.environmentVariableCollection;
    const cli = resolveCli(context.extensionPath);
    const bin = path.dirname(cli);
    // Never add "." for a PATH-only lookup or split a directory into multiple entries.
    if (!path.isAbsolute(cli) || bin.includes(path.delimiter)) {
        env.delete("PATH");
        return;
    }
    env.description = "Makes the owlr CLI available in integrated terminals.";
    // Preserve the user's command priority. Updating the same key replaces the old VSIX path.
    env.append("PATH", path.delimiter + bin);
}

function runSetup(cli: string) {
    vscode.window.createTerminal({ name: "Owlr AI setup", shellPath: cli, shellArgs: ["init"] }).show();
}

export function registerCli(context: vscode.ExtensionContext, onInstalled?: () => void) {
    updateTerminalPath(context);
    const installer = bundledInstaller(context.extensionPath);
    const installed = installedCli();
    void vscode.commands.executeCommand("setContext", "owlr.hasInstaller", !!installer);

    async function install(setup: boolean) {
        if (!installer) return;
        const failure = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: "Owlr AI: installing the CLI…" },
            () => new Promise<string | undefined>(resolve => execFile(installer, ["/quiet"], { windowsHide: true, timeout: 60_000 },
                (error, _stdout, stderr) => resolve(error ? (stderr.trim() || error.message) : undefined))));
        if (failure || !existsSync(installed)) {
            void vscode.window.showErrorMessage(`Owlr AI could not install the CLI: ${failure || installed + " was not found."}`);
            return;
        }
        updateTerminalPath(context);
        onInstalled?.();
        void vscode.window.showInformationMessage("Owlr AI installed. Open a new external terminal and run owlr --version.");
        if (setup) runSetup(installed);
    }

    const installLabel = "Install CLI Globally";
    const setupLabel = "Install & Set Up Agents";
    async function confirmInstall(setup: boolean) {
        const label = setup ? setupLabel : installLabel;
        const choice = await vscode.window.showInformationMessage(
            setup ? "Owlr AI needs a stable CLI location for agent hooks." : "Install the Owlr AI CLI for your Windows account?",
            { modal: true, detail: `This will install or replace ${installed} and add its folder to your user PATH.` }, label);
        if (choice === label) await install(setup);
    }

    context.subscriptions.push(
        vscode.commands.registerCommand("owlr.installCli", () => confirmInstall(false)),
        vscode.commands.registerCommand("owlr.setup", () => {
            if (installer && !existsSync(installed)) return confirmInstall(true);
            runSetup(resolveCli(context.extensionPath));
        })
    );

    const offered = "owlr.globalCliOffered";
    if (installer && !existsSync(installed) && !context.globalState.get(offered)) {
        void context.globalState.update(offered, true);
        void vscode.window.showInformationMessage(
            "Run owlr --version in a new integrated terminal. To use owlr outside the editor, install it for your Windows account and add it to your user PATH.",
            installLabel, setupLabel, "Not Now"
        ).then(choice => {
            if (choice === installLabel || choice === setupLabel) return install(choice === setupLabel);
        });
    }
}
