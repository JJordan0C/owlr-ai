// Runs against the VS Code editor in an isolated workspace, no Owlr CLI or hooks.
const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

exports.run = async () => {
    const log = line => fs.appendFileSync(process.env.OWLR_TEST_LOG, line + "\n");
    const waitFor = async (condition, message) => {
        for (let i = 0; i < 100; i++) {
            if (condition()) return;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.fail(message);
    };
    const harness = vscode.extensions.getExtension("local.owlr-blame-harness");
    assert.ok(harness, "the isolated host harness was not loaded");
    const { workspaceState: state } = await harness.activate();
    const subscriptions = [];
    const context = { subscriptions, workspaceState: state,
        extensionUri: vscode.Uri.file(process.env.OWLR_EXTENSION) };
    const file = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, "blame.txt");
    const rows = () => state.get("aiBlame.v1")?.[0]?.[1]?.lines;
    const fileTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === file.toString());
    const originalWarning = vscode.window.showWarningMessage;
    const originalQuickPick = vscode.window.showQuickPick;
    try {
        const { createAttribution } = require(path.join(process.env.OWLR_EXTENSION, "out/attribution-editor"));
        const record = createAttribution(context);
        await vscode.commands.executeCommand("owlr.toggleAttribution");
        fs.writeFileSync(file.fsPath, "a\nb\nc\n");
        const doc = await vscode.workspace.openTextDocument(file);
        const editor = await vscode.window.showTextDocument(doc, { preview: false });
        record(doc, [[1,1]], { agent: "Codex", title: "Host fixture", time: 123 });
        await waitFor(() => rows()?.[0][0] === 1, "original attribution was not saved");
        assert.equal(await editor.edit(edit => edit.insert(new vscode.Position(0,0), "new\n")), true);
        await waitFor(() => rows()?.[0][0] === 2, "insert did not shift attribution");
        assert.equal(await doc.save(), true);
        assert.equal(await vscode.window.tabGroups.close(fileTabs()), true);
        await waitFor(() => fileTabs().length === 0, "the original editor tab remained open");
        // Recreate the controller (as on extension activation), using the real
        // workspace storage, then ensure its restored marker survives reopening.
        subscriptions.splice(0).forEach(item => item.dispose());
        createAttribution(context);
        const unchanged = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(unchanged, { preview: false });
        assert.equal(rows()[0][0], 2);
        assert.equal(await vscode.window.tabGroups.close(fileTabs()), true);
        await waitFor(() => fileTabs().length === 0, "the unchanged editor tab remained open");
        fs.writeFileSync(file.fsPath, "external\nnew\na\nb\nc\n");
        const replaced = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(replaced, { preview: false });
        await waitFor(() => /^external/.test(replaced.getText()), "the editor did not reload the external change");
        await waitFor(() => state.get("aiBlame.v1")?.length === 0, "external edit did not clear attribution");
        const reopenedEditor = await vscode.window.showTextDocument(replaced, { preview: false });
        const { createAttribution: factory } = require(path.join(process.env.OWLR_EXTENSION, "out/attribution-editor"));
        subscriptions.splice(0).forEach(item => item.dispose());
        const recordAgain = factory(context);
        recordAgain(replaced, [[1,1], [3,3]], { agent: "Codex", title: "Fixture", time: 123 });
        await waitFor(() => rows()?.length === 2, "could not save two markers");
        assert.equal(await reopenedEditor.edit(edit => edit.replace(replaced.lineAt(1).range, "manually changed")), true);
        await waitFor(() => rows()?.length === 1 && rows()[0][0] === 3, "manual rewrite did not clear only the touched marker");
        assert.equal(await replaced.save(), true);

        // Show the real picker for a marked and a rewritten line, then dismiss it as Escape does.
        for (const [line, label] of [[3, "Agent: Codex"], [1, "No AI Blame marker on this line"]]) {
            const selection = new vscode.Selection(line, 0, line, 1);
            reopenedEditor.selection = selection;
            const before = { text: replaced.getText(), version: replaced.version };
            let items, closed = false;
            vscode.window.showQuickPick = (rows, ...rest) => { items = rows; return originalQuickPick.call(vscode.window, rows, ...rest); };
            const command = vscode.commands.executeCommand("owlr.showLineAttribution").then(() => { closed = true; });
            await waitFor(() => items, "the current line picker did not open");
            await new Promise(resolve => setTimeout(resolve, 300));
            assert.equal(closed, false, "the picker closed before it was dismissed");
            assert.equal(items[0].label, label);
            await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
            await waitFor(() => closed, "dismissing the picker did not finish the command");
            await command;
            assert.equal(vscode.window.activeTextEditor, reopenedEditor, "the picker changed the active editor");
            assert.ok(reopenedEditor.selection.isEqual(selection), "the picker changed the selection");
            assert.deepEqual({ text: replaced.getText(), version: replaced.version }, before, "the picker changed the document");
        }

        // Open a second split of the same file and verify cancel, confirm, immediate reload and a subsequent edit.
        await vscode.window.showTextDocument(replaced, { viewColumn: vscode.ViewColumn.Beside, preview: false });
        assert.ok(vscode.window.visibleTextEditors.length >= 2, "expected two open splits for the clear test");
        let warningPrompt;
        vscode.window.showWarningMessage = async (message, options, ...items) => {
            warningPrompt = { message, options, items };
            return undefined;
        };
        await vscode.commands.executeCommand("owlr.clearAttribution");
        assert.equal(warningPrompt?.options?.modal, true, "clear confirmation was not modal");
        assert.match(warningPrompt?.options?.detail ?? "", /current workspace/i);
        assert.equal(rows()?.length, 1, "cancelling clear did not preserve markers");

        // Schedule a fresh save and immediately confirm clear before the 300ms timer fires.
        recordAgain(replaced, [[2,2]], { agent: "Gemini", title: "Pending save", time: 124 });
        vscode.window.showWarningMessage = async (_message, _options, ...items) => items[0];
        await vscode.commands.executeCommand("owlr.clearAttribution");
        assert.deepEqual(state.get("aiBlame.v1"), [], "confirmed clear did not empty persisted markers");
        assert.equal(state.get("aiBlame.enabled"), true, "clear altered aiBlame.enabled preference");
        // Wait past the debounced save timer to prove the scheduled save did not restore old markers.
        await new Promise(resolve => setTimeout(resolve, 400));
        assert.deepEqual(state.get("aiBlame.v1"), [], "scheduled save restored markers after clear");

        // Immediate reload: recreate the controller and confirm markers remain cleared while new edits work.
        subscriptions.splice(0).forEach(item => item.dispose());
        const recordAfterReload = factory(context);
        assert.deepEqual(state.get("aiBlame.v1"), [], "reloading after clear restored markers");
        recordAfterReload(replaced, [[0,0]], { agent: "Claude Code", title: "Fresh edit", time: 125 });
        await waitFor(() => rows()?.length === 1 && rows()[0][0] === 0 && rows()[0][1].agent === "Claude Code",
            "new verified edit after clear did not record fresh markers");

        log("PASS real VS Code: shift on editor edit, unchanged reopen, external rewrite clears, manual rewrite only clears touched marker, current line picker, clear cancel/confirm/reload/subsequent edit");
        log("done");
    } catch (error) {
        log(error.stack ?? String(error));
        throw error;
    } finally {
        vscode.window.showWarningMessage = originalWarning;
        vscode.window.showQuickPick = originalQuickPick;
        subscriptions.forEach(item => item.dispose());
    }
};
