const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");

const { dispatchSnapshot, desktopAddition, toolChanges } = require("../out/patch");
const { resolveReveal, snapshotLineEdits } = require("../out/change-attribution");

test("snapshot aligns separated edits and rejects ambiguous duplicate lines", () => {
    assert.deepEqual(snapshotLineEdits("one\ntwo\nthree\nfour\n", "ONE\ntwo\nthree\nFOUR\n"), [
        { start: 0, removed: ["one"], inserted: ["ONE"] },
        { start: 3, removed: ["four"], inserted: ["FOUR"] }
    ]);
    assert.equal(snapshotLineEdits("repeat\nend\n", "repeat\nrepeat\nend\n"), undefined);
    assert.equal(snapshotLineEdits("line\n".repeat(2500), "other\n".repeat(2500)), undefined);
    assert.deepEqual(snapshotLineEdits("one\n", "one"), []);
});

test("Desktop add only credits matching creation contents, not a later write or a missing receipt", () => {
    function attribute(diff, disk) {
        const change = desktopAddition("a.txt", diff);
        let a;
        if (change) resolveReveal(change, disk, "Codex Desktop")?.attribute(written => { a = { written }; });
        return a;
    }
    assert.deepEqual(attribute("\uFEFFfirst\r\nsecond\r\n", "first\nsecond\n"), { written: [[0, 1]] });
    assert.equal(attribute("first\nsecond\n", "first\nrewritten\n"), undefined);
    assert.equal(attribute(undefined, "unknown\n"), undefined);
    assert.equal(attribute("", ""), undefined);
    assert.equal(attribute("same\n", "same"), undefined);
});

function cliChanges(...body) {
    const command = ["*** Begin Patch", ...body, "*** End Patch", ""].join("\r\n");
    return toolChanges("apply_patch", { command }, null);
}

function cliWritten(change, disk) {
    let written;
    resolveReveal(change, disk, "Codex CLI")?.attribute(lines => { written = lines; });
    return written;
}

test("Codex CLI Add File credits the exact creation, never a later append or rewrite", () => {
    const [change] = cliChanges("*** Add File: demo.txt", "+first");
    assert.deepEqual(cliWritten(change, "first\n"), [[0, 0]]);
    assert.equal(cliWritten(change, "first\nsecond\n"), undefined);
    assert.equal(cliWritten(change, "first"), undefined);
    assert.equal(cliWritten(change, "rewritten\n"), undefined);
});

test("Codex CLI creations preserve line endings, empty lines and whitespace, independently of neighboring hunks", () => {
    const [first, empty, update, second] = cliChanges(
        "*** Add File: first.txt", "+first  ", "+",
        "*** Add File: empty.txt",
        "*** Update File: existing.txt", "@@", "-before", "+after",
        "*** Delete File: deleted.txt",
        "*** Add File: second.txt", "+second");
    assert.deepEqual(cliWritten(first, "first  \n\n"), [[0, 1]]);
    assert.equal(cliWritten(first, "first\n\n"), undefined);
    assert.equal(cliWritten(empty, ""), undefined);
    assert.deepEqual(cliWritten(update, "after\n"), [[0, 0]]);
    assert.deepEqual(cliWritten(second, "second\n"), [[0, 0]]);
});

test("Codex CLI rejects an unrecognized Add File section without dropping other files", () => {
    const changes = cliChanges("*** Add File: bad.txt", "+first", "@@", "+second",
        "*** Add File: good.txt", "+third");
    assert.deepEqual(changes.map(change => change.path), ["good.txt"]);
    assert.deepEqual(cliWritten(changes[0], "third\n"), [[0, 0]]);
});

test("Added-file hunks without a complete creation receipt never grant attribution", () => {
    const incomplete = { path: "demo.txt", added: true,
        hunks: [{ anchor: "", lines: ["+first"], eof: false }] };
    assert.equal(cliWritten(incomplete, "first\nsecond\n"), undefined);
});

function editorFixture(t, text) {
    const changes = [], commands = new Map(), visible = new Map(), visibleSplit = new Map(), saved = new Map([["aiBlame.enabled", true]]);
    const file = path.resolve("fixture.txt");
    let picker, opened, editorsChanged, warningChoice, lastWarning, shown;
    const document = () => ({
        uri: { scheme: "file", toString: () => "file:fixture" }, version: 1,
        getText: () => text, get lineCount() { return text.split("\n").length; },
        lineAt: line => ({ range: { line } })
    });
    let doc = document();
    const editor = { document: doc, selection: { active: { line: 0 } }, setDecorations: (s, decorations) => visible.set(s.index, decorations.map(d => d.range.line)) };
    const splitEditor = { document: doc, setDecorations: (s, decorations) => visibleSplit.set(s.index, decorations.map(d => d.range.line)) };
    let idx = 0;
    const events = () => ({ dispose() {} });
    const api = {
        Uri: { joinPath() {} },
        MarkdownString: class { appendText() {} },
        workspace: {
            getWorkspaceFolder: () => ({}), textDocuments: [doc],
            onDidOpenTextDocument(fn) { opened = fn; return events(); },
            onDidChangeTextDocument(fn) { changes.push(fn); return events(); }
        },
        window: {
            visibleTextEditors: [editor, splitEditor], activeTextEditor: editor,
            async showQuickPick(items, options) { shown = { items, options }; },
            onDidChangeVisibleTextEditors(fn) { editorsChanged = fn; return events(); },
            createTextEditorDecorationType: () => ({ ...events(), index: idx++ }),
            showWarningMessage: async (message, options, ...items) => {
                lastWarning = { message, options, items };
                return warningChoice ? items[0] : undefined;
            },
            createQuickPick() {
                picker = {
                    items: [], selectedItems: [], dispose() {}, show() {},
                    hide() { this.hidden?.(); },
                    onDidChangeSelection(fn) { this.changed = fn; return events(); },
                    onDidAccept(fn) { this.accepted = fn; return events(); },
                    onDidHide(fn) { this.hidden = fn; return events(); }
                };
                return picker;
            },
            setStatusBarMessage() {}
        },
        commands: { registerCommand(id, fn) { commands.set(id, fn); return events(); } }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? api : load.call(this, id, ...args);
    });
    // Load the controller with this test's VS Code events and workspace state.
    delete require.cache[require.resolve("../out/attribution-editor")];
    const { createAttribution } = require("../out/attribution-editor");
    mock.mock.restore();
    const context = { subscriptions: [], workspaceState: {
        get: (k, fallback) => saved.get(k) ?? fallback,
        async update(k, value) { if (value === undefined) saved.delete(k); else saved.set(k, value); }
    } };
    let record = createAttribution(context);
    t.after(() => context.subscriptions.forEach(d => d.dispose()));

    function accept(change, agent) {
        if (change) resolveReveal(change, text, agent)?.attribute((written, before) =>
            record(doc, written, { agent, title: "Fixture", time: doc.version }, before));
    }
    function reload(after) {
        const prior = text;
        text = after;
        doc.version++;
        // A synchronous clean buffer replacement followed by the agent receipt.
        changes.forEach(h => h({ document: doc, contentChanges: [{ rangeOffset: 0, rangeLength: prior.length,
            range: { start: { line: 0, character: 0 }, end: { line: prior.split("\n").length - 1, character: 0 } },
            text: after }] }));
        return prior;
    }
    function type(line, value) {
        const lines = text.split("\n"), start = { line, character: 0 };
        const change = { rangeOffset: lines.slice(0, line).join("\n").length + (line ? 1 : 0), rangeLength: lines[line].length,
            range: { start, end: { line, character: lines[line].length } }, text: value };
        lines[line] = value;
        text = lines.join("\n");
        doc.version++;
        doc.isDirty = true;
        changes.forEach(h => h({ document: doc, contentChanges: [change] }));
    }
    async function ask(line = 0) {
        editor.selection = { active: { line } };
        await commands.get("owlr.showLineAttribution")();
        return shown.items.map(item => item.label);
    }
    function reopen(after) {
        doc.isClosed = true;
        text = after;
        editor.document = splitEditor.document = doc = document();
        api.workspace.textDocuments = [doc];
        opened(doc);
        editorsChanged();
    }
    const gemini = (before, version = 1) => dispatchSnapshot(
        { version, kind: "snapshotEdit", path: file, before, text }, change => accept(change, "Gemini"));
    const filter = (labels, cancel = false) => {
        const result = commands.get("owlr.filterAttribution")();
        if (cancel) picker.hide();
        else {
            picker.changed(labels.map(label => picker.items.find(item => item.label === label)));
            picker.accepted();
        }
        return result;
    };
    const clear = async (confirm = true) => {
        warningChoice = confirm;
        await commands.get("owlr.clearAttribution")();
        return lastWarning;
    };
    const restart = () => { context.subscriptions.splice(0).forEach(item => item.dispose()); record = createAttribution(context); };
    return { api, ask, type, getShown: () => shown, file, visible, visibleSplit, accept, reload, reopen, gemini, filter, clear, saved, commands, getPicker: () => picker, restart };
}

test("AI Blame keeps subsets, cancels safely, and clears the saved filter for future agents", async t => {
    const { file, visible, accept, filter, saved, commands, getPicker, restart } = editorFixture(t, "one\ntwo\n");
    accept(desktopAddition(file, "one\ntwo\n"), "Codex Desktop");
    await filter(["Codex Desktop"]);
    assert.deepEqual(saved.get("aiBlame.agents"), ["Codex Desktop"]);
    assert.deepEqual(visible.get(2), [0, 1]);

    await filter([], true);
    assert.deepEqual(saved.get("aiBlame.agents"), ["Codex Desktop"]);
    assert.deepEqual(visible.get(2), [0, 1]);

    await filter(["All agents"]);
    assert.equal(saved.has("aiBlame.agents"), false);
    assert.deepEqual(visible.get(2), [0, 1]);
    await filter(["All agents", "Codex Desktop"]);
    assert.deepEqual(saved.get("aiBlame.agents"), ["Codex Desktop"]);
    await filter(["All agents", "Codex Desktop"]);
    assert.equal(saved.has("aiBlame.agents"), false);
    restart();
    accept(desktopAddition(file, "one\ntwo\n"), "New Provider");
    assert.deepEqual(visible.get(9), [0, 1]);
    const pending = filter([], true);
    await pending;
    assert.deepEqual(getPicker().selectedItems.map(item => item.label), ["All agents"]);
    assert.ok(getPicker().items.some(item => item.label === "New Provider"));
    await commands.get("owlr.toggleAttribution")();
    await filter(["Codex Desktop"]);
    assert.equal(saved.get("aiBlame.enabled"), false);
    assert.deepEqual(saved.get("aiBlame.agents"), ["Codex Desktop"]);
});

test("the current line reports agent, group and time, including on a blank line", async t => {
    const { file, accept, ask, getShown } = editorFixture(t, "one\n\n");
    accept(desktopAddition(file, "one\n\n"), "Codex Desktop");
    const expected = ["Agent: Codex Desktop", "Group: Fixture", "Time: " + new Date(1).toLocaleString()];
    assert.deepEqual(await ask(0), expected);
    assert.deepEqual(await ask(1), expected);
    assert.equal(getShown().options.title, "Owlr AI Blame: Line 2");
    assert.deepEqual(await ask(2), ["No AI Blame marker on this line"]);
});

test("the current line explains hidden, filtered and manually rewritten markers", async t => {
    const { file, accept, ask, type, filter, commands, visible } = editorFixture(t, "one\ntwo\n");
    accept(desktopAddition(file, "one\ntwo\n"), "Codex Desktop");
    await filter(["Gemini"]);
    assert.deepEqual(await ask(0), ["Marker hidden by the agent filter"]);
    assert.deepEqual(await ask(2), ["No AI Blame marker on this line"]);
    await filter(["All agents"]);
    type(0, "mine");
    assert.deepEqual(visible.get(2), [1]);
    assert.deepEqual(await ask(0), ["No AI Blame marker on this line"]);
    assert.equal((await ask(1))[0], "Agent: Codex Desktop");
    await commands.get("owlr.toggleAttribution")();
    assert.deepEqual(await ask(1), ["AI Blame markers are hidden"]);
});

test("the current line reports stale markers until an edit or clear drops them", async t => {
    const { file, accept, ask, type, reopen, clear } = editorFixture(t, "one\ntwo\n");
    accept(desktopAddition(file, "one\ntwo\n"), "Codex Desktop");
    reopen("external\ntwo\n");
    assert.deepEqual(await ask(1), ["AI Blame markers are out of date"]);
    type(0, "mine");
    assert.deepEqual(await ask(1), ["No AI Blame marker on this line"]);
    accept(desktopAddition(file, "mine\ntwo\n"), "Codex Desktop");
    reopen("external\ntwo\n");
    await clear();
    assert.deepEqual(await ask(1), ["No AI Blame marker on this line"]);
});

test("the current line respects the workspace boundary and a missing editor", async t => {
    const { api, file, accept, ask } = editorFixture(t, "one\n");
    accept(desktopAddition(file, "one\n"), "Codex Desktop");
    api.workspace.getWorkspaceFolder = () => undefined;
    assert.deepEqual(await ask(0), ["AI Blame is not available here"]);
    api.window.activeTextEditor = undefined;
    assert.deepEqual(await ask(0), ["No active editor"]);
});

test("creation and Gemini snapshot use the editor event path; latest writer wins and filter only hides", async t => {
    const { file, visible, accept, reload, gemini, filter } = editorFixture(t, "old\nkeep\nremove\n");
    accept(desktopAddition(file, "old\nkeep\nremove\n"), "Codex Desktop");
    assert.deepEqual(visible.get(2), [0, 1, 2]);

    const previous = reload("new\nkeep\nremove\n");
    assert.equal(await gemini(previous), true);
    assert.deepEqual(visible.get(2), [1, 2]);
    assert.deepEqual(visible.get(3), [0]);
    accept(desktopAddition(file, previous), "Codex Desktop");
    assert.deepEqual(visible.get(2), [1, 2]);
    assert.deepEqual(visible.get(3), [0]);

    const beforeDelete = reload("new\nkeep\n");
    assert.equal(await gemini(beforeDelete), true);
    assert.deepEqual(visible.get(2), [1]);
    assert.deepEqual(visible.get(3), [0]);
    assert.equal(await gemini(beforeDelete, 2), false);

    await filter(["Codex Desktop"]);
    assert.deepEqual(visible.get(2), [1]);
    assert.deepEqual(visible.get(3), []);
    await filter(["Gemini", "Codex Desktop"]);
    assert.deepEqual(visible.get(2), [1]);
    assert.deepEqual(visible.get(3), [0]);
});

test("a stale Codex hunk cannot claim a different line that already had the replacement text", t => {
    const content = "old\nkeep\nnew\n";
    const { file, visible, accept, reload } = editorFixture(t, content);
    const [create] = toolChanges("Write", { file_path: file, content }, { type: "create" });
    accept(create, "Claude Code");
    assert.deepEqual(visible.get(0), [0, 1, 2]);
    const [change] = cliChanges("*** Update File: fixture.txt", "@@", "-old", "+new");
    reload("manual\nkeep\nnew\n");
    accept(change, "Codex");
    assert.deepEqual(visible.get(1), []);
    assert.deepEqual(visible.get(0), []);
    // A duplicate receipt is just as uncertain.
    accept(change, "Codex");
    assert.deepEqual(visible.get(1), []);
});

test("a verified Gemini snapshot restores untouched Codex markers after reopening a changed file", async t => {
    const { visible, accept, reopen, gemini } = editorFixture(t, "one\ntwo\n");
    const [created] = cliChanges("*** Add File: fixture.txt", "+one", "+two");
    accept(created, "Codex");
    assert.deepEqual(visible.get(1), [0, 1]);
    reopen("one\nTWO\n");
    assert.deepEqual(visible.get(1), []);
    assert.equal(await gemini("one\ntwo\n"), true);
    assert.deepEqual(visible.get(1), [0]);
    assert.deepEqual(visible.get(3), [1]);
});

test("a full snapshot can verify new lines without reviving stale markers from an older file", async t => {
    const { visible, accept, reopen, gemini } = editorFixture(t, "old\ntwo\n");
    const [created] = cliChanges("*** Add File: fixture.txt", "+old", "+two");
    accept(created, "Codex");
    reopen("manual\nTWO\n");
    assert.deepEqual(visible.get(1), []);
    assert.equal(await gemini("manual\ntwo\n"), true);
    assert.deepEqual(visible.get(1), []);
    assert.deepEqual(visible.get(3), [1]);
});

test("clearAttribution confirms workspace scope, repaints all splits, drops pending reloads and scheduled saves, and preserves preferences", async t => {
    const { file, visible, visibleSplit, accept, reload, gemini, filter, clear, saved, restart } = editorFixture(t, "one\ntwo\nthree\n");
    accept(desktopAddition(file, "one\ntwo\nthree\n"), "Codex Desktop");
    await filter(["Codex Desktop"]);
    assert.deepEqual(visible.get(2), [0, 1, 2]);
    assert.deepEqual(visibleSplit.get(2), [0, 1, 2]);

    // Cancelling must preserve in-memory markers, both splits and preferences.
    const cancelledPrompt = await clear(false);
    assert.equal(cancelledPrompt.options.modal, true);
    assert.match(cancelledPrompt.options.detail, /current workspace/i);
    assert.deepEqual(visible.get(2), [0, 1, 2]);
    assert.deepEqual(visibleSplit.get(2), [0, 1, 2]);

    // Trigger a clean reload (schedules 40ms dirty-check timer and stashes a pending predecessor)
    // while the 300ms save timer is also pending, then confirm clear immediately.
    const beforeReload = reload("one\nTWO\nthree\n");
    await clear(true);
    assert.deepEqual(visible.get(2), []);
    assert.deepEqual(visibleSplit.get(2), []);
    assert.deepEqual(saved.get("aiBlame.v1"), []);
    assert.equal(saved.get("aiBlame.enabled"), true);
    assert.deepEqual(saved.get("aiBlame.agents"), ["Codex Desktop"]);

    // Wait past both the 40ms reload timer and the 300ms debounced save timer.
    await new Promise(resolve => setTimeout(resolve, 380));
    assert.deepEqual(saved.get("aiBlame.v1"), []);
    assert.deepEqual(visible.get(2), []);
    assert.deepEqual(visibleSplit.get(2), []);

    // A late verified snapshot matching the pre-clear reload must NOT resurrect cleared Codex Desktop markers.
    assert.equal(await gemini(beforeReload), true);
    assert.deepEqual(visible.get(2), []);
    assert.deepEqual(visibleSplit.get(2), []);
    // Gemini is still filtered out because display preferences stayed intact.
    assert.deepEqual(visible.get(3), []);

    // After switching back to All agents and restarting, only the fresh post-clear Gemini edit survives.
    await filter(["All agents"]);
    assert.deepEqual(visible.get(3), [1]);
    assert.deepEqual(visibleSplit.get(3), [1]);
    await new Promise(resolve => setTimeout(resolve, 350));
    restart();
    assert.deepEqual(visible.get(7), []); // Codex Desktop (index 2 + 5) stayed cleared
    assert.deepEqual(visible.get(8), [1]); // Gemini (index 3 + 5) survived
});
