import * as vscode from "vscode";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { bundledInstaller, resolveCli } from "./cli";
import { FollowTarget, sameTarget } from "./follow";
import { watchSetting } from "./watch";
import type { OwlStatus } from "./startup";

type Choice = vscode.QuickPickItem & { target?: FollowTarget };
type State = {
    connected: number; folders: number; editor: boolean; current: FollowTarget; name: string;
    starting: boolean; defaultTarget: FollowTarget; inherited: boolean;
};

const showControls = "owlr.showControls";
export const toggleControls = "owlr.toggleControls";
const actions = new Map([
    ["setup", "owlr.setup"], ["install", "owlr.installCli"], ["map", "owlr.showMap"],
    ["settings", "workbench.action.openSettings"]
]);

// The same owl as media/owl.svg, inline so controls.js can move the pupils
// towards the pointer and blink. Each eye is a group the script scales for a blink.
const owlEye = (cx: number, iris: string) => `<g class="eye" data-cx="${cx}" data-cy="7.05">
<circle cx="${cx}" cy="7.05" r="2.35" fill="${iris}"/>
<g class="pupil"><circle cx="${cx}" cy="7.2" r="1.1" fill="#161821"/><circle cx="${cx + 0.45}" cy="6.75" r="0.38" fill="#fff"/></g></g>`;
const owlMarkup = `<svg id="owl" viewBox="0 0 16 16" width="34" height="34" aria-hidden="true">
<path fill="#8b91a6" d="M1.3 0.9 L5.1 3.5 Q6.9 3.7 8 5 Q9.1 3.7 10.9 3.5 L14.7 0.9 L14.1 5.8 Q15.3 8.6 14.6 11.4 Q13.4 15.4 8 15.6 Q2.6 15.4 1.4 11.4 Q0.7 8.6 1.9 5.8 Z"/>
<g fill="#2a2d3a"><path d="M2.3 10.2 Q2.4 13 4.4 14.8 Q3.4 12.6 3.4 10 Z"/><path d="M13.7 10.2 Q13.6 13 11.6 14.8 Q12.6 12.6 12.6 10 Z"/></g>
${owlEye(5, "#ff9957")}${owlEye(11, "#62adff")}
<path fill="#ffbf77" d="M7.1 9.5 L8 11.4 L8.9 9.5 Z"/></svg>`;

// Stable keys keep a click on a session from selecting a different row after a refresh.
export function targetKey(target: FollowTarget) {
    return Buffer.from(JSON.stringify(target)).toString("base64url");
}

export function controlRows(choices: Choice[], current: FollowTarget) {
    return choices.flatMap(({ target, label, description }) => {
        if (!target) return [];
        const session = typeof target === "object" && !!target.session;
        return [{
            key: targetKey(target), selected: sameTarget(target, current),
            label: label.replace(/^(?:\s*\$\([\w-]+\) )+/, ""),
            detail: description?.replace(/^Current(?: · |$)/, ""),
            session, child: session && !!target.subagent, active: /^(?:\s*\$\(arrow-small-right\) )?\$\(circle-filled\)/.test(label),
            agent: typeof target === "object" ? target.agent : undefined
        }];
    });
}

// The panel's preferred width in CSS pixels when it opens a new split.
export const panelWidth = 360;

// The webview reports its width in the new, evenly split group, so the two
// groups together span about twice that. Editor layout sizes are proportions.
export async function narrowPanel(width: unknown) {
    if (typeof width !== "number" || !(width > panelWidth + 40)) return;
    await vscode.commands.executeCommand("vscode.setEditorLayout",
        { orientation: 0, groups: [{ size: 2 * width - panelWidth }, { size: panelWidth }] });
}

function connection(state: State) {
    if (state.starting) return "Connecting…";
    if (!state.folders) return "No folder open";
    if (!state.connected) return "Listener unavailable";
    return state.folders === 1 ? "Connected" : `${state.connected}/${state.folders} folders connected`;
}

export class Controls {
    private view?: vscode.WebviewPanel;
    private state?: State;
    private cli = "Checking…";
    private terminal = true;
    private readonly version: string;
    private readonly installer: boolean;
    private readonly terminalWatch: ReturnType<typeof watchSetting>;
    private readonly pending = new Set<string>();

    constructor(private context: vscode.ExtensionContext, private choices: () => Choice[],
        private select: (target: FollowTarget | undefined) => Promise<void>, private status: OwlStatus,
        private setEditorWatch: (enabled: boolean) => Promise<void>) {
        this.version = context.extension.packageJSON.version;
        this.installer = !!bundledInstaller(context.extensionPath);
        this.terminalWatch = watchSetting("terminal", enabled => { this.terminal = enabled; this.render(); });
        context.subscriptions.push(this.terminalWatch, { dispose: () => this.view?.dispose() },
            vscode.commands.registerCommand(showControls, () => this.show()),
            vscode.commands.registerCommand(toggleControls, () => this.toggle()));
        this.checkCli();
    }

    checkCli() {
        const file = resolveCli(this.context.extensionPath);
        execFile(file, ["--version"], { windowsHide: true, timeout: 5000, maxBuffer: 1024 }, (err, stdout) => {
            if (file !== resolveCli(this.context.extensionPath)) return;
            this.cli = err ? "Unavailable" : stdout.trim().replace(/^owlr\s+/, "");
            this.render();
        });
    }

    private followKey(key: unknown) {
        const item = this.choices().find(row => row.target && targetKey(row.target) === key);
        if (item?.target) return this.select(item.target);
    }

    private async handleAction(action: unknown, key: unknown, enabled: unknown) {
        if (typeof action !== "string" || this.pending.has(action)) return;
        if (action !== "follow" && action !== "inherit") this.pending.add(action);
        try {
            if (action === "follow") return await this.followKey(key);
            if (action === "inherit") return await this.select(undefined);
            if (action === "default") {
                this.send();
                const target = this.choices().find(row => row.target && targetKey(row.target) === key)?.target;
                if (!target || (typeof target === "object" && (target.session || target.subagent))) return;
                const value = typeof target === "string" ? target : "agent:" + target.agent;
                return await vscode.workspace.getConfiguration("owlr").update("defaultFollow", value, vscode.ConfigurationTarget.Global);
            }
            if (action === "editor" || action === "terminal") {
                if (typeof enabled !== "boolean") return;
                this.send();
                if (action === "editor") return await this.setEditorWatch(enabled);
                return await this.terminalWatch.set(resolveCli(this.context.extensionPath), enabled);
            }
            const command = actions.get(action);
            if (!command || (action === "install" && !this.installer)) return;
            if (action === "settings") return await vscode.commands.executeCommand(command, "@ext:JJordan0C.owlr");
            return await vscode.commands.executeCommand(command);
        } catch (error) {
            void vscode.window.showErrorMessage(`Owlr AI: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.pending.delete(action);
            this.send();
        }
    }

    update(state: State) {
        this.state = state;
        this.render();
    }

    private render() {
        const s = this.state;
        if (!s) return;
        if (!s.starting && this.cli !== "Checking…") this.status.ready(s.name);
        this.send();
    }

    private send() {
        const s = this.state;
        if (!this.view?.visible || !s) return;
        void this.view.webview.postMessage({
            version: this.version, cli: this.cli, connection: connection(s), connected: !!s.connected,
            editor: s.editor, terminal: this.terminal, installer: this.installer,
            defaultKey: targetKey(s.defaultTarget), inherited: s.inherited, pending: [...this.pending],
            rows: controlRows(this.choices(), s.current)
        });
    }

    // The status item opens the panel and a second click closes it. A panel
    // hidden behind another tab is brought forward instead of closed.
    private toggle() {
        if (this.view?.visible) this.view.dispose();
        else this.show();
    }

    private show() {
        if (this.view) {
            this.view.reveal(this.view.viewColumn);
            this.send();
            return;
        }
        const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
        const groups = () => vscode.window.tabGroups?.all.length ?? 0;
        const before = groups();
        const view = vscode.window.createWebviewPanel("owlr.controls", "Owlr AI",
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
            { enableScripts: true, localResourceRoots: [media] });
        this.view = view;
        // Opening beside a single editor splits the window in half. Narrow
        // only that split, once, and leave any layout the user arranged alone.
        // The group count reaches the extension later, so check it on "ready".
        let narrow = before === 1;
        view.iconPath = vscode.Uri.joinPath(media, "owl.svg");
        const web = view.webview;
        const asset = (file: string) => web.asWebviewUri(vscode.Uri.joinPath(media, file));
        const nonce = randomBytes(16).toString("hex");
        const receive = web.onDidReceiveMessage(message => {
            if (message?.action === "ready") {
                if (narrow) {
                    narrow = false;
                    if (groups() === 2 && view.viewColumn === vscode.ViewColumn.Two) void narrowPanel(message.width);
                }
                return this.send();
            }
            return this.handleAction(message?.action, message?.key, message?.enabled);
        });
        const visibility = view.onDidChangeViewState(() => this.send());
        view.onDidDispose(() => {
            receive.dispose();
            visibility.dispose();
            if (this.view === view) this.view = undefined;
        });
        web.html = `<!doctype html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${web.cspSource}; style-src ${web.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset("controls.css")}"></head><body>
<main>
<header>${owlMarkup}
<h1>Owlr AI</h1><span id="version"></span></header>
<div id="connection" role="status"></div>
<dl><dt>CLI</dt><dd id="cli"></dd></dl>
<section><h2>All projects</h2>
<div class="setting"><label for="default">Default follow</label><select id="default" disabled></select></div>
<div class="setting"><span id="editor-label">Editor watch</span><button role="switch" aria-checked="false" aria-labelledby="editor-label" id="editor" data-action="editor" disabled></button></div>
<div class="setting"><span id="terminal-label">Terminal watch</span><button role="switch" aria-checked="false" aria-labelledby="terminal-label" id="terminal" data-action="terminal" disabled></button></div>
</section>
<section><h2>This project <span id="scope"></span></h2>
<button id="inherit" data-action="inherit" hidden>Use default</button>
<p id="paused" hidden>Editor watch is off. Your follow choice is saved.</p>
<div id="modes"></div></section>
<section><h2>Sessions <span id="active"></span></h2><div id="sessions"></div></section>
<nav aria-label="Owlr tools">
<button data-action="setup"><svg viewBox="0 0 24 24"><path d="M12 14H5a3 3 0 0 0-3 3v3M16 17h6m-3-3v6"/><circle cx="9" cy="7" r="4"/></svg>Set Up Agents</button>
<button data-action="install" hidden><svg viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>Install CLI Globally</button>
<button data-action="map"><svg viewBox="0 0 24 24"><path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15"/></svg>Project Map</button>
<button data-action="settings"><svg viewBox="0 0 24 24"><path d="M3 7h3m5 0h10M3 17h10m5 0h3"/><circle cx="8.5" cy="7" r="2.5"/><circle cx="15.5" cy="17" r="2.5"/></svg>Settings</button>
</nav></main>
<script nonce="${nonce}" src="${asset("controls.js")}"></script></body></html>`;
    }
}
