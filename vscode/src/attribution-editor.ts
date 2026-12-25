import * as vscode from "vscode";
import { AttributionStore, digest } from "./attribution";
import type { AttributionPatch } from "./change-attribution";
import type { Attribution, Entry } from "./attribution";
import type { Agent } from "./groups";

const STORE = "aiBlame.v1";
const KNOWN: Agent[] = ["Claude Code", "Codex", "Codex Desktop", "Gemini"];

export function createAttribution(context: vscode.ExtensionContext) {
    const state = context.workspaceState;
    const store = new AttributionStore(state.get(STORE));
    // Hold a single hidden predecessor for an open document. Never restore it
    // merely because the file content happens to change again.
    let pending = new WeakMap<vscode.TextDocument, { previous: Entry; next: string }>();
    const hashes = new WeakMap<vscode.TextDocument, string>();
    let generation = 0;
    let enabled = state.get("aiBlame.enabled", false);
    const savedAgents = state.get<Agent[]>("aiBlame.agents");
    const known = new Set<Agent>([...KNOWN, ...(savedAgents ?? []), ...store.saved().flatMap(([, entry]) => entry.lines.map(([, by]) => by.agent))]);
    let agents = savedAgents && new Set(savedAgents);
    const styleIndex = (agent: Agent) => {
        const index = KNOWN.indexOf(agent);
        return index < 0 ? KNOWN.length : index;
    };
    const styles = Array.from({ length: KNOWN.length + 1 }, (_, index) => vscode.window.createTextEditorDecorationType({
        gutterIconPath: vscode.Uri.joinPath(context.extensionUri, "media", "blame-" + index + ".svg"),
        gutterIconSize: "contain"
    }));
    const key = (doc: vscode.TextDocument) => doc.uri.toString();
    const eligible = (doc: vscode.TextDocument) => doc.uri.scheme === "file" && vscode.workspace.getWorkspaceFolder(doc.uri);
    let writes = Promise.resolve();
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const saveNow = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        const snapshot = store.saved();
        writes = writes.then(() => state.update(STORE, snapshot)).catch(error => console.warn("Owlr AI Blame state:", error));
        return writes;
    };
    const scheduleSave = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(saveNow, 300);
    };
    const observe = (doc: vscode.TextDocument) => {
        if (!eligible(doc)) return "";
        const uri = key(doc);
        const previous = store.entry(uri);
        if (!previous) return "";
        const hash = digest(doc.getText());
        hashes.set(doc, hash);
        if (previous.digest !== hash) {
            // Opening a file for replay can precede its verified receipt.
            // Hide stale offsets immediately, just as on a clean reload.
            pending.set(doc, { previous, next: hash });
            store.clear(uri);
            scheduleSave();
        }
        return hash;
    };
    const verifiedLines = (doc: vscode.TextDocument) => store.lines(key(doc), hashes.get(doc) ?? observe(doc));
    const visible = (by: Attribution) => !agents || agents.has(by.agent);
    const formatTime = (by: Attribution) => new Date(by.time).toLocaleString();
    const describeLine = (editor?: vscode.TextEditor): vscode.QuickPickItem[] => {
        if (!editor) return [{ label: "No active editor", detail: "Open a file and place the cursor on a line first." }];
        const file = editor.document;
        if (!eligible(file)) return [{ label: "AI Blame is not available here", detail: "It covers files on disk inside an open workspace folder." }];
        if (!enabled) return [{ label: "AI Blame markers are hidden", detail: "Run Owlr AI: Toggle AI Blame to show them." }];
        const lines = verifiedLines(file);
        // An edit in the editor drops the predecessor, so one still held here
        // means the current content replaced the version its markers describe.
        if (!lines && pending.has(file)) {
            return [{ label: "AI Blame markers are out of date", detail: "The file changed and its saved markers no longer match the content." }];
        }
        const by = lines?.find(([line]) => line === editor.selection.active.line)?.[1];
        if (!by) return [{ label: "No AI Blame marker on this line", detail: "Owlr has no verified agent edit for its current content." }];
        if (!visible(by)) return [{ label: "Marker hidden by the agent filter", detail: "Run Owlr AI: Filter AI Blame Agents to change which agents are shown." }];
        return [{ label: "Agent: " + by.agent }, { label: "Group: " + by.title }, { label: "Time: " + formatTime(by) }];
    };
    const repaint = (doc?: vscode.TextDocument) => {
        for (const editor of vscode.window.visibleTextEditors) {
            if (doc && editor.document !== doc) continue;
            const file = editor.document;
            const lines = enabled ? verifiedLines(file) : undefined;
            const decorations: vscode.DecorationOptions[][] = styles.map(() => []);
            for (const [line, by] of lines ?? []) {
                if (line >= file.lineCount || !visible(by)) continue;
                const hover = new vscode.MarkdownString();
                hover.appendText(by.agent + " · " + by.title + " · " + formatTime(by));
                decorations[styleIndex(by.agent)].push({ range: file.lineAt(line).range, hoverMessage: hover });
            }
            styles.forEach((style, i) => editor.setDecorations(style, decorations[i]));
        }
    };
    context.subscriptions.push(
        { dispose: () => styles.forEach(style => style.dispose()) },
        vscode.commands.registerCommand("owlr.toggleAttribution", async () => {
            enabled = !enabled;
            await state.update("aiBlame.enabled", enabled);
            repaint();
            void vscode.window.setStatusBarMessage("Owlr AI Blame " + (enabled ? "enabled" : "hidden"), 2500);
        }),
        vscode.commands.registerCommand("owlr.showLineAttribution", async () => {
            const editor = vscode.window.activeTextEditor;
            await vscode.window.showQuickPick(describeLine(editor), {
                title: "Owlr AI Blame" + (editor ? ": Line " + (editor.selection.active.line + 1) : ""),
                placeHolder: "Press Escape to return to the editor"
            });
        }),
        vscode.commands.registerCommand("owlr.filterAttribution", () => new Promise<void>((resolve, reject) => {
            type Row = vscode.QuickPickItem & { agent?: Agent };
            const all: Row = { label: "All agents", description: "Includes agents observed later" };
            const rows: Row[] = Array.from(known, agent => ({ label: agent, agent }));
            const picker = vscode.window.createQuickPick<Row>();
            picker.title = "Owlr AI Blame: Filter Agents";
            picker.canSelectMany = true;
            picker.items = [all, ...rows];
            let selected: readonly Row[] = agents ? rows.filter(row => agents?.has(row.agent!)) : [all];
            picker.selectedItems = selected;
            picker.onDidChangeSelection(items => {
                const mixed = items.includes(all) && items.length > 1;
                selected = !mixed ? items : selected.includes(all) ? items.filter(row => row !== all) : [all];
                if (mixed) picker.selectedItems = selected;
            });
            let accepted = false;
            picker.onDidAccept(() => {
                accepted = true;
                agents = selected.includes(all) ? undefined : new Set(selected.flatMap(row => row.agent ?? []));
                void state.update("aiBlame.agents", agents ? Array.from(agents) : undefined)
                    .then(() => { repaint(); resolve(); }, reject);
                picker.hide();
            });
            picker.onDidHide(() => { picker.dispose(); if (!accepted) resolve(); });
            picker.show();
        })),
        vscode.commands.registerCommand("owlr.clearAttribution", async () => {
            const clear = "Clear Markers";
            const choice = await vscode.window.showWarningMessage(
                "Clear stored AI Blame markers for this workspace?",
                {
                    modal: true,
                    detail: "Removes saved AI Blame gutter markers for the current workspace only. Files, Git history, Last AI Changes, other workspaces, and AI Blame display preferences stay intact."
                },
                clear
            );
            if (choice !== clear || disposed) return;
            generation++;
            pending = new WeakMap();
            store.clearAll();
            repaint();
            await saveNow();
            void vscode.window.setStatusBarMessage("Owlr AI Blame markers cleared for this workspace", 2500);
        }),
        vscode.workspace.onDidOpenTextDocument(observe),
        vscode.window.onDidChangeVisibleTextEditors(() => repaint()),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (!contentChanges.length || !eligible(document)) return;
            pending.delete(document);
            const uri = key(document);
            if (!store.has(uri)) return;
            const oldHash = hashes.get(document);
            const hash = digest(document.getText());
            const version = document.version;
            const gen = generation;
            hashes.set(document, hash);
            const update = (dirty: boolean) => {
                if (disposed || gen !== generation || hashes.get(document) !== hash || document.version !== version || document.isClosed) return;
                if (oldHash && dirty) {
                    store.change(uri, oldHash, hash, contentChanges, document.lineCount);
                } else if (!store.lines(uri, hash)) {
                    const previous = store.entry(uri);
                    if (previous && previous.digest === oldHash) {
                        pending.set(document, { previous, next: hash });
                    }
                    store.clear(uri);
                }
                scheduleSave();
                repaint(document);
            };
            // VS Code may deliver the first editor edit before updating isDirty.
            // Do not remap a clean reload unless the editor confirms the same
            // document version became dirty. A superseding edit is safer to drop.
            if (document.isDirty) update(true);
            else {
                const previous = store.entry(uri);
                if (previous && previous.digest === oldHash && previous.digest !== hash) {
                    pending.set(document, { previous, next: hash });
                }
                setTimeout(() => {
                    if (gen !== generation) return;
                    if (document.isDirty) pending.delete(document);
                    update(document.isDirty);
                }, 40);
            }
        }),
        { dispose: () => { disposed = true; if (timer) void saveNow(); } }
    );
    for (const doc of vscode.workspace.textDocuments) observe(doc);
    repaint();
    return (doc: vscode.TextDocument, ranges: [number, number][], by: Attribution, patch?: AttributionPatch) => {
        if (!eligible(doc)) return;
        const uri = key(doc);
        const hash = digest(doc.getText());
        hashes.set(doc, hash);
        const prior = pending.get(doc);
        const verified = patch && prior?.next === hash && prior.previous.digest === patch.before
            ? { previous: prior.previous, edits: patch.edits } : undefined;
        // A hunk can match text that was already present elsewhere after an
        // intervening write. Keep the evidence for duplicate or later receipts.
        if (patch?.reconstructed && prior && !verified) {
            if (store.entry(uri) === prior.previous && store.clear(uri)) scheduleSave();
            repaint(doc);
            return;
        }
        pending.delete(doc);
        if (known.size < 128) known.add(by.agent);
        store.record(uri, hash, ranges, doc.lineCount, { ...by, title: by.title.slice(0, 160) }, verified);
        scheduleSave();
        repaint(doc);
    };
}
