const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { groupCommit } = require("../out/group-git");

test("a group gets the commit that changed every file to its recorded contents", async () => {
    const files = ["a.ts", "b.ts"].map(name => ({
        repo: "/project", name, base: "before", digest: createHash("sha256").update(name + "\n").digest("hex")
    }));
    const readGit = async (_repo, command, ...args) => {
        switch (command) {
            case "log":
                assert.ok(args.includes("before..HEAD"));
                return "partial\ndifferent\nmatched\n";
            case "diff-tree": return args.at(-1) === "partial" ? "a.ts\0" : "a.ts\0b.ts\0";
            case "cat-file": {
                const [commit, name] = args.at(-1).split(":");
                return commit === "different" && name === "b.ts" ? "other" : name + "\r\n";
            }
            default: throw Error(command);
        }
    };
    assert.equal(await groupCommit(files, readGit), "matched");
    const historyReads = [];
    const emptyHistory = async (_repo, command) => {
        historyReads.push(command);
        return "";
    };
    assert.equal(await groupCommit(files, emptyHistory), undefined);
    assert.deepEqual(historyReads, ["log"]);
    files[1].repo = "/other";
    assert.equal(await groupCommit(files, readGit), undefined);
});

test("a group matches paths with spaces and non-ASCII characters exactly", async () => {
    const names = ["src/order details.ts", "src/caffè.ts"];
    const files = names.map(name => ({
        repo: "/project", name, base: "before", digest: createHash("sha256").update(name + "\n").digest("hex")
    }));
    const changed = {
        partial: ["src/order details.ts"],
        "other-folder": ["src/order details.ts", "vendor/src/caffè.ts"],
        matched: ["src/caffè.ts", "README.md", "src/order details.ts"]
    };
    const logPaths = [], blobs = [];
    const readGit = async (_repo, command, ...args) => {
        switch (command) {
            case "log":
                logPaths.push(args.slice(args.indexOf("--") + 1));
                return "partial\nother-folder\nmatched\n";
            case "diff-tree":
                assert.ok(args.includes("-z"));
                return changed[args.at(-1)].map(name => name + "\0").join("");
            case "cat-file":
                // Each blob holds its own path, so the digest only matches when the path is exact.
                blobs.push(args.at(-1));
                return args.at(-1).slice(args.at(-1).indexOf(":") + 1) + "\n";
            default: throw Error(command);
        }
    };
    assert.equal(await groupCommit(files, readGit), "matched");
    assert.ok(logPaths[0].includes("src/order details.ts"));
    assert.deepEqual(blobs, ["matched:src/order details.ts", "matched:src/caffè.ts"]);
});

test("Last AI Changes scopes stored groups, mixed edits and the last badge to open folders", async t => {
    const Module = require("node:module");
    const path = require("node:path");
    const { fileURLToPath, pathToFileURL } = require("node:url");
    const first = path.resolve("app"), second = path.resolve("app-other");
    const folder = fsPath => ({ uri: { scheme: "file", fsPath } });
    const entry = root => ({ uri: pathToFileURL(path.join(root, "index.ts")).href, line: 0 });
    const local = entry(first), other = entry(second);
    const history = [
        { id: "foreign", title: "Other project", files: [other], structure: { summary: "Added module", lines: ["Added module"] } },
        { id: "empty", title: "No changes", files: [] },
        { id: "both", title: "Both", agent: "Codex", files: [local, other] }
    ];
    let updateFolders;
    const commands = {}, picker = { onDidAccept() {}, onDidChangeValue() {}, onDidHide() {}, show() {} };
    const vscode = {
        EventEmitter: class { fire() {} },
        Uri: { parse: uri => ({ scheme: "file", fsPath: fileURLToPath(uri) }) },
        TreeItem: class { constructor(label) { this.label = label; } },
        ThemeIcon: class {}, TreeItemCollapsibleState: { Collapsed: 1 },
        workspace: { workspaceFolders: [folder(first)], onDidChangeWorkspaceFolders(fn) { updateFolders = fn; } },
        window: {
            createTreeView: () => ({ onDidChangeVisibility() {} }), onDidChangeWindowState() {},
            createQuickPick: () => picker
        },
        commands: { registerCommand: (id, fn) => { commands[id] = fn; }, async executeCommand() {} }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    const { Groups } = require("../out/groups");
    mock.mock.restore();
    const undone = new Set();
    const tree = new Groups({ get: (key, fallback) => key === "modificationGroups.v1" ? history : fallback, update() {} }, () => 1,
        (id, agent, file) => id === "both" && agent === "Codex" && undone.has(file));
    const ids = () => tree.getChildren().map(group => group.id);
    assert.deepEqual(ids(), ["both"]);
    assert.deepEqual(tree.getChildren(history[2]), [local]);
    assert.equal(tree.getTreeItem(history[2]).label, "(last) Both");
    assert.equal(tree.getTreeItem(history[2]).description, "Codex · 1 file");
    const shown = [];
    vscode.Range = class {};
    vscode.workspace.openTextDocument = async uri => ({ uri, lineCount: 1, lineAt: () => ({ range: { start: 0 } }) });
    vscode.window.showTextDocument = (doc, opts) => shown.push([doc.uri.fsPath, opts.viewColumn]);
    await tree.open(other);
    await tree.open(local);
    assert.deepEqual(shown, [[path.join(first, "index.ts"), 1]]);
    tree.record("outside", "Wrong window", "Codex", other);
    tree.record("both", "Outside follow-up", "Codex", other);
    assert.equal(history[2].title, "Both");
    vscode.workspace.workspaceFolders = [];
    updateFolders();
    assert.deepEqual(ids(), []);
    vscode.workspace.workspaceFolders = [folder(first), folder(second)];
    updateFolders();
    assert.deepEqual(ids(), ["foreign", "both"]);
    assert.deepEqual(tree.getChildren(history[2]), [local, other]);
    assert.equal(tree.getTreeItem(history[2]).description, "Codex · 2 files");
    assert.equal(tree.getChildren(history[0])[0].kind, "structure");
    assert.equal(tree.getTreeItem(history[0]).description, "1 file");
    assert.equal(tree.getTreeItem(history[0]).label, "(last) Other project");
    undone.add(path.join(first, "index.ts"));
    assert.deepEqual(tree.getChildren(history[2]), [other]);
    assert.equal(tree.getTreeItem(history[2]).description, "Codex · 1 file");
    undone.add(path.join(second, "index.ts"));
    assert.deepEqual(ids(), ["foreign"]);
    undone.clear();
    assert.deepEqual(tree.getChildren(history[2]), [local, other]);

    // A single prompt can edit files in more than one folder, in either order.
    const change = prefix => ({ before: prefix + "0", after: prefix + "1", summary: prefix, lines: ["+ " + prefix] });
    tree.setStructure("both", change("a"), first);
    tree.setStructure("both", change("b"), second);
    tree.setStructure("both", { ...change("a"), before: "a1", after: "a2" }, first);
    assert.equal(tree.structureBefore("both", first), "a0");
    assert.equal(tree.structureBefore("both", second), "b0");
    assert.deepEqual([...tree.snapshots(first)].sort(), ["a0", "a2"]);
    assert.deepEqual([...tree.snapshots(second)].sort(), ["b0", "b1"]);
    assert.deepEqual(tree.withStructure(second).map(g => [g.before, g.after]), [["b0", "b1"]]);
    assert.deepEqual(tree.withStructure(first).map(g => [g.before, g.after]), [["a0", "a2"]]);
    const changes = () => tree.getChildren(history[2]).filter(n => n.kind === "structure")
        .flatMap(n => tree.getChildren(n).map(line => line.text));
    assert.deepEqual(changes().sort(), ["+ a", "+ b"]);
    vscode.workspace.workspaceFolders = [folder(second)];
    updateFolders();
    assert.deepEqual(changes(), ["+ b"]);
    vscode.workspace.workspaceFolders = [folder(first), folder(second)];
    updateFolders();
    assert.deepEqual(changes().sort(), ["+ a", "+ b"]);
    history.push({ id: "bare", title: "No agent", files: [local, other, other] });
    vscode.workspace.workspaceFolders = [folder(first)];
    updateFolders();
    tree.onDidChangeTreeData = () => ({ dispose() {} });
    vscode.workspace.asRelativePath = uri => uri.fsPath;
    commands["owlr.browseGroups"]();
    const rows = () => picker.items.map(row => [row.label, row.description]);
    assert.deepEqual(rows(), [["$(chevron-right) (last) Both", "Codex · 1 file"], ["$(chevron-right) No agent", "1 file"]]);
});

function agentFilter(t, groups) {
    const Module = require("node:module");
    const path = require("node:path");
    const { fileURLToPath, pathToFileURL } = require("node:url");
    const root = path.resolve("app");
    const entry = name => ({ uri: pathToFileURL(path.join(root, name)).href, line: 0 });
    const commands = {}, context = {}, pickers = [], messages = [], view = { onDidChangeVisibility() {} };
    const state = new Map([["modificationGroups.v1", groups.map(group => ({ files: [entry(group.id + ".ts")], ...group }))]]);
    const vscode = {
        EventEmitter: class {
            listeners = new Set();
            event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
            fire() { for (const fn of this.listeners) fn(); }
        },
        Uri: { parse: uri => ({ scheme: "file", fsPath: fileURLToPath(uri), toString: () => uri }) },
        TreeItem: class { constructor(label) { this.label = label; } },
        ThemeIcon: class {}, TreeItemCollapsibleState: { Collapsed: 1 }, TabInputText: class { constructor(uri) { this.uri = uri; } },
        workspace: {
            workspaceFolders: [{ uri: { scheme: "file", fsPath: root } }], onDidChangeWorkspaceFolders() {},
            getWorkspaceFolder: () => ({}), asRelativePath: uri => path.basename(uri.fsPath)
        },
        window: {
            createTreeView: () => view, onDidChangeWindowState() {},
            createQuickPick() {
                const picker = {
                    show() {}, dispose() {}, hide() { this.hidden(); },
                    onDidAccept(fn) { this.accept = fn; }, onDidHide(fn) { this.hidden = fn; },
                    onDidChangeSelection(fn) { this.changed = fn; },
                    onDidChangeValue(fn) { this.typed = fn; },
                    type(value) { this.value = value; this.typed(value); },
                    // Like VS Code, match the label unless the row is always shown.
                    results() {
                        const query = this.value.trim().toLowerCase();
                        return this.items.filter(row => row.alwaysShow || row.label.toLowerCase().includes(query));
                    },
                    // Like VS Code, report every ticked row after each click.
                    tick(...labels) {
                        this.selectedItems = this.items.filter(row => labels.includes(row.label) !== this.selectedItems.includes(row));
                        this.changed(this.selectedItems);
                    },
                    ticked() { return this.selectedItems.map(row => row.label); }
                };
                pickers.push(picker);
                return picker;
            },
            async showInformationMessage(...args) { messages.push(args); return args[1]; }
        },
        commands: {
            registerCommand: (id, fn) => { commands[id] = fn; },
            async executeCommand(id, key, value) { assert.equal(id, "setContext"); context[key] = value; }
        }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    delete require.cache[require.resolve("../out/groups")];
    const { Groups } = require("../out/groups");
    mock.mock.restore();
    const memento = {
        get: (key, fallback) => state.has(key) ? structuredClone(state.get(key)) : fallback,
        async update(key, value) { if (value === undefined) state.delete(key); else state.set(key, structuredClone(value)); }
    };
    const open = hidden => {
        const tree = new Groups(memento, () => 1, hidden);
        return { tree, ids: () => tree.getChildren().map(group => group.id) };
    };
    const run = id => { commands[id](); return pickers.at(-1); };
    const choose = (...labels) => { const picker = run("owlr.filterGroups"); picker.tick(...labels); picker.accept(); };
    return { root, vscode, view, context, state, messages, entry, open, run, choose };
}
const recorded = [
    { id: "c2", title: "Cart", agent: "Claude Code" },
    { id: "x2", title: "Totals", agent: "Codex", structure: { summary: "+1 route", lines: ["+ route"] } },
    { id: "d1", title: "Desktop", agent: "Codex Desktop" },
    { id: "old", title: "Before agents were recorded" },
    { id: "x1", title: "Checkout", agent: "Codex" }
];

test("the agent filter applies to the tree and the picker, survives a reload and keeps the full history", async t => {
    const { root, view, context, state, entry, open, run, choose } = agentFilter(t, recorded);
    let { tree, ids } = open();
    const everything = ["c2", "x2", "d1", "old", "x1"];
    assert.deepEqual(ids(), everything);
    assert.equal(view.description, "");
    assert.equal(context["owlr.groupsFiltered"], false);

    choose("Codex");
    assert.deepEqual(ids(), ["x2", "x1"]);
    assert.equal(view.description, "Codex");
    assert.equal(context["owlr.groupsFiltered"], true);
    const [group] = tree.getChildren();
    assert.deepEqual(tree.getChildren(group).map(node => node.kind ?? node.uri), ["structure", entry("x2.ts").uri]);
    assert.equal(tree.getTreeItem(group).label, "Totals", "(last) still means the newest change of any agent");
    const browser = run("owlr.browseGroups");
    const labels = () => browser.items.map(row => row.label);
    assert.equal(browser.title, "Owlr AI · Codex");
    assert.deepEqual(labels(), ["$(chevron-right) Totals", "$(chevron-right) Checkout"]);

    tree.record("c3", "Hidden", "Claude Code", entry("c3.ts"));
    tree.record("x3", "Shown", "Codex", entry("x3.ts"));
    assert.deepEqual(ids(), ["x3", "x2", "x1"]);
    assert.deepEqual(labels(), ["$(chevron-right) (last) Shown", "$(chevron-right) Totals", "$(chevron-right) Checkout"]);
    assert.deepEqual(tree.withStructure(root), []);

    ({ tree, ids } = open());
    assert.deepEqual(ids(), ["x3", "x2", "x1"]);
    assert.equal(view.description, "Codex");

    choose("Claude Code");
    assert.deepEqual(ids(), ["x3", "c3", "c2", "x2", "x1"]);
    assert.equal(view.description, "Claude Code, Codex");
    choose("All agents");
    assert.deepEqual(ids(), ["x3", "c3", ...everything]);
    assert.equal(view.description, "");
    assert.equal(context["owlr.groupsFiltered"], false);
    assert.deepEqual([...state.keys()], ["modificationGroups.v1"]);
});

test("Browse Change Groups finds files of collapsed groups by name or path", async t => {
    const { root, vscode, entry, open, run, choose } = agentFilter(t, [
        { id: "cart", title: "Cart", agent: "Codex", files: ["web/checkout.ts", "cart.ts", "undone/checkout.ts"] },
        { id: "totals", title: "Totals", agent: "Claude Code", files: ["api/Checkout.ts"] },
        { id: "pay", title: "Fix checkout totals", agent: "Codex", files: ["web/checkout.ts"] },
        { id: "docs", title: "Docs", agent: "Codex", files: ["readme.md"] }
    ].map(group => ({ ...group, files: group.files.map(name => ({ uri: pathToFileURL(path.resolve("app", name)).href, line: 0 })) })));
    vscode.workspace.asRelativePath = uri => path.relative(root, uri.fsPath).replaceAll("\\", "/");
    const { tree } = open((_id, _agent, file) => file.includes("undone"));
    const picker = run("owlr.browseGroups");
    const rows = () => picker.results().map(row => row.label.trim() + (row.label.includes("$(file)") ? " < " + row.description : ""));
    const pick = label => { picker.selectedItems = [picker.results().find(row => row.label.includes(label))]; picker.accept(); };
    const collapsed = ["(last) Cart", "Totals", "Fix checkout totals", "Docs"].map(label => "$(chevron-right) " + label);
    picker.type("");
    assert.deepEqual(rows(), collapsed);

    // The same basename in two folders, the same file in two groups, and an undone file.
    picker.type("CHECKOUT.ts ");
    assert.deepEqual(rows(), [
        "$(chevron-right) (last) Cart", "$(file) web/checkout.ts < (last) Cart",
        "$(chevron-right) Totals", "$(file) api/Checkout.ts < Totals",
        "$(chevron-right) Fix checkout totals", "$(file) web/checkout.ts < Fix checkout totals"
    ]);
    for (const query of ["api/check", "api\\check"]) {
        picker.type(query);
        assert.deepEqual(rows(), ["$(chevron-right) Totals", "$(file) api/Checkout.ts < Totals"], query);
    }
    // Windows shows a file reached through a linked folder with its full path.
    const { asRelativePath } = vscode.workspace;
    vscode.workspace.asRelativePath = uri => "D:\\real\\" + asRelativePath(uri).replaceAll("/", "\\");
    for (const query of ["real/api", "api/check", "api\\check"]) {
        picker.type(query);
        assert.deepEqual(rows(), ["$(chevron-right) Totals", "$(file) D:\\real\\api\\Checkout.ts < Totals"], query);
    }
    vscode.workspace.asRelativePath = asRelativePath;
    picker.type("docs");
    assert.deepEqual(rows(), ["$(chevron-right) Docs"], "titles still match");
    for (const query of ["missing.ts", "undone"]) {
        picker.type(query);
        assert.deepEqual(rows(), [], query);
    }
    picker.type("   ");
    assert.deepEqual(rows(), collapsed);

    // Choosing a group clears the search, and that late event keeps the chosen row active.
    picker.type("cart.ts");
    pick("Cart");
    assert.equal(picker.value, "");
    const active = picker.activeItems;
    assert.deepEqual(active.map(row => row.label), ["$(chevron-down) (last) Cart"]);
    const expanded = rows(), items = picker.items;
    assert.equal(expanded.length, 6);
    picker.typed("");
    assert.equal(picker.items, items);
    picker.type("readme");
    assert.deepEqual(rows(), ["$(chevron-right) Docs", "$(file) readme.md < Docs"]);
    // A change recorded during a search keeps the results of that search.
    tree.record("new", "Later", "Codex", entry("guide/readme.md"));
    assert.deepEqual(rows(), ["$(chevron-right) (last) Later", "$(file) guide/readme.md < (last) Later",
        "$(chevron-right) Docs", "$(file) readme.md < Docs"]);
    picker.type("");
    assert.deepEqual(rows(), ["$(chevron-right) (last) Later", ...expanded.map(row => row.replace("(last) ", ""))]);

    choose("Claude Code");
    picker.type("checkout");
    assert.deepEqual(rows(), ["$(chevron-right) Totals", "$(file) api/Checkout.ts < Totals"]);
    const shown = [];
    let hidden = 0;
    vscode.Range = class {};
    vscode.workspace.openTextDocument = async uri => ({ uri, lineCount: 1, lineAt: () => ({ range: { start: 0 } }) });
    vscode.window.showTextDocument = async doc => { shown.push(doc.uri.fsPath); };
    picker.hide = () => { hidden++; };
    pick("api/Checkout.ts");
    await new Promise(setImmediate);
    assert.deepEqual(shown, [path.join(root, "api", "Checkout.ts")]);
    assert.equal(hidden, 1);
});

test("All agents and a choice of agents exclude each other in the filter", t => {
    const { open, run } = agentFilter(t, recorded);
    const { ids } = open();
    const picker = run("owlr.filterGroups");
    assert.deepEqual(picker.items.map(row => row.label), ["All agents", "Claude Code", "Codex", "Codex Desktop"]);
    assert.deepEqual(picker.ticked(), ["All agents"]);
    picker.tick("Codex");
    assert.deepEqual(picker.ticked(), ["Codex"]);
    picker.tick("Codex Desktop");
    assert.deepEqual(picker.ticked(), ["Codex", "Codex Desktop"]);
    picker.tick("All agents");
    assert.deepEqual(picker.ticked(), ["All agents"]);
    picker.tick("Claude Code");
    assert.equal(ids().length, 5, "nothing changes until the choice is confirmed");
    picker.tick("Claude Code");
    picker.accept();
    assert.equal(ids().length, 5, "confirming without a tick shows every group");
});

test("a filter without matches can be cleared from the picker", t => {
    const { state, context, open, run } = agentFilter(t, recorded);
    state.set("modificationGroups.agents", ["Gemini"]);
    const { ids } = open();
    assert.deepEqual(ids(), []);
    assert.equal(context["owlr.groupsFiltered"], true);
    const filter = run("owlr.filterGroups");
    assert.deepEqual(filter.ticked(), ["Gemini"], "an agent without groups can still be unticked");
    const picker = run("owlr.browseGroups");
    assert.equal(picker.placeholder, "No changes from Gemini");
    assert.equal(picker.items.length, 1);
    picker.selectedItems = picker.items;
    picker.accept();
    assert.equal(picker.items.length, 5);
    assert.equal(picker.title, "Owlr AI");
    assert.equal(ids().length, 5);
});

test("tabs collected while a filter is active can be shown at once", async t => {
    const { vscode, messages, entry, open, choose } = agentFilter(t, recorded);
    const { tree, ids } = open();
    const tab = { input: new vscode.TabInputText(vscode.Uri.parse(entry("cart.ts").uri)) };
    vscode.window.tabGroups = { all: [{ tabs: [tab] }], async close() {} };
    vscode.window.showQuickPick = async picks => picks;
    vscode.window.showInputBox = async () => "Checkout review";
    await tree.collect();
    assert.equal(messages.length, 0);
    choose("Codex");
    await tree.collect();
    assert.deepEqual(messages, [['The agent filter hides "Checkout review".', "Show All Agents"]]);
    assert.equal(ids().length, 7);
});

function copyPaths(t, history, folders) {
    const Module = require("node:module");
    const path = require("node:path");
    const { fileURLToPath } = require("node:url");
    const { isInside } = require("../out/workspace");
    const commands = {}, clipboard = [], saved = [];
    let updateFolders;
    const folder = fsPath => ({ name: path.basename(fsPath), uri: { scheme: "file", fsPath } });
    const owner = file => vscode.workspace.workspaceFolders.filter(f => isInside(f.uri.fsPath, file))
        .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
    const vscode = {
        EventEmitter: class { fire() {} },
        Uri: { parse: uri => ({ scheme: new URL(uri).protocol.slice(0, -1), fsPath: uri.startsWith("file:") ? fileURLToPath(uri) : "" }) },
        TreeItem: class { constructor(label) { this.label = label; } },
        ThemeIcon: class {}, TreeItemCollapsibleState: { Collapsed: 1 },
        workspace: {
            workspaceFolders: folders.map(folder), onDidChangeWorkspaceFolders(fn) { updateFolders = fn; },
            getWorkspaceFolder: uri => owner(uri.fsPath),
            asRelativePath(file) {
                const opened = owner(file);
                if (!opened) return file;
                const relative = path.relative(opened.uri.fsPath, file).split(path.sep).join("/");
                return this.workspaceFolders.length > 1 ? opened.name + "/" + relative : relative;
            }
        },
        window: { createTreeView: () => ({ onDidChangeVisibility() {} }), onDidChangeWindowState() {} },
        commands: { registerCommand: (id, fn) => { commands[id] = fn; }, async executeCommand() {} },
        env: { clipboard: { async writeText(text) { clipboard.push(text); } } }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    delete require.cache[require.resolve("../out/groups")];
    const { Groups } = require("../out/groups");
    mock.mock.restore();
    const undone = new Set();
    const tree = new Groups({ get: (key, fallback) => key === "modificationGroups.v1" ? history : fallback, update(...args) { saved.push(args); } },
        () => 1, (id, agent, file) => undone.has(file));
    return {
        tree, clipboard, saved, undone, copy: group => commands["owlr.copyGroupPaths"](group),
        openFolders(...paths) { vscode.workspace.workspaceFolders = paths.map(folder); updateFolders(); }
    };
}

test("Copy Relative Paths lists the visible files of a group without changing it", async t => {
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    const web = path.resolve("web"), api = path.resolve("api"), closed = path.resolve("web-old");
    const entry = (...names) => ({ uri: pathToFileURL(path.join(...names)).href, line: 7 });
    const change = { before: "b", after: "a", summary: "+1 route", lines: ["+ route /secret"] };
    const group = {
        id: "both", title: "Fix the secret checkout prompt", agent: "Codex", structures: { [web]: change, [api]: change },
        files: [entry(api, "src", "index.ts"), entry(web, "src", "index.ts"), entry(closed, "src", "index.ts"),
            entry(web, "docs", "order details.md"), entry(api, "src", "index.ts"), { uri: "untitled:Untitled-1", line: 0 }]
    };
    const before = structuredClone(group);
    const { tree, clipboard, saved, undone, copy, openFolders } = copyPaths(t, [group], [web, api]);
    assert.deepEqual(tree.getChildren(group).slice(0, 2).map(node => node.kind), ["structure", "structure"]);

    await copy(group);
    assert.deepEqual(clipboard, ["api/src/index.ts\nweb/src/index.ts\nweb/docs/order details.md"]);
    undone.add(path.join(web, "src", "index.ts"));
    await copy(group);
    assert.equal(clipboard.at(-1), "api/src/index.ts\nweb/docs/order details.md");
    undone.clear();

    openFolders(web);
    await copy(group);
    assert.equal(clipboard.at(-1), "src/index.ts\ndocs/order details.md");
    await copy();
    await copy({ ...group });
    assert.equal(clipboard.length, 3, "only a listed group is copied");

    undone.add(path.join(web, "src", "index.ts")).add(path.join(web, "docs", "order details.md"));
    await copy(group);
    undone.clear();
    openFolders();
    await copy(group);
    assert.equal(clipboard.length, 3, "the clipboard is left alone without visible files");
    assert.deepEqual(group, before);
    assert.deepEqual(saved, []);
});

test("Copy Relative Paths stays relative when a folder was opened through a link", async t => {
    const fs = require("node:fs");
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(require("node:os").tmpdir(), "owlr-groups-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const repo = path.join(dir, "repo"), real = path.join(repo, "pkg"), link = path.join(dir, "link"), other = path.join(dir, "other");
    fs.mkdirSync(real, { recursive: true });
    fs.mkdirSync(other);
    fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    const entry = root => ({ uri: pathToFileURL(path.join(root, "src", "index.ts")).href, line: 0 });
    const group = { id: "linked", title: "Linked", files: [entry(real), entry(link), entry(other)] };
    const { tree, clipboard, copy, openFolders } = copyPaths(t, [group], [link, other]);
    const resolved = async () => {
        const deadline = Date.now() + 5000;
        while (!tree.roots.includes(real)) {
            assert.ok(Date.now() < deadline, "the link was not resolved");
            await new Promise(setImmediate);
        }
    };

    await resolved();
    await copy(group);
    assert.deepEqual(clipboard, ["link/src/index.ts\nother/src/index.ts"]);
    openFolders(repo, link);
    await resolved();
    await copy(group);
    assert.equal(clipboard.at(-1), "repo/pkg/src/index.ts\nlink/src/index.ts", "an open folder keeps its own name");
    openFolders(real);
    await copy(group);
    assert.equal(clipboard.at(-1), "src/index.ts");
});

test("Copy Relative Paths is offered on groups only", () => {
    const { commands, menus } = require("../package.json").contributes;
    const command = "owlr.copyGroupPaths";
    assert.equal(commands.find(c => c.command === command).title, "Copy Relative Paths");
    assert.deepEqual(menus["view/item/context"].filter(i => i.command === command),
        [{ command, when: "view == owlr.groups && viewItem == owlrGroup" }]);
    assert.equal(menus.commandPalette.find(i => i.command === command).when, "false");
});
