const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

test("active playback labels follow speed and pause changes while preserving configuration scope", async t => {
    const commands = {}, buttons = [], writes = [];
    let change, choice, input, workspaceValue;
    const settings = { charactersPerSecond: 25, maxSecondsPerEdit: null };
    const disposable = { dispose() {} };
    const subscribe = () => disposable;
    const vscode = {
        ConfigurationTarget: { Global: 1, Workspace: 2 },
        DecorationRangeBehavior: { ClosedClosed: 0 }, StatusBarAlignment: { Right: 2 }, ThemeColor: class {}, EventEmitter: class { dispose() {} },
        commands: { registerCommand(name, fn) { commands[name] = fn; return disposable; } },
        workspace: {
            registerTextDocumentContentProvider: subscribe, onDidChangeTextDocument: subscribe, onDidCloseTextDocument: subscribe,
            onDidChangeConfiguration(fn) { change = fn; return disposable; },
            getConfiguration: () => ({
                get: key => settings[key],
                inspect: () => ({ workspaceValue }),
                update(key, value, target) {
                    writes.push([key, value, target]);
                    settings[key] = value;
                    change({ affectsConfiguration: section => section === "owlr." + key });
                }
            })
        },
        window: {
            createTextEditorDecorationType: subscribe, onDidChangeVisibleTextEditors: subscribe,
            createStatusBarItem() { const button = { ...disposable, show() { this.visible = true; }, hide() { this.visible = false; } }; buttons.push(button); return button; },
            showQuickPick: items => items[choice],
            showInputBox({ validateInput }) {
                for (const invalid of ["", "0", "1.5", "501"]) assert.ok(validateInput(invalid));
                for (const valid of ["1", "500"]) assert.equal(validateInput(valid), undefined);
                return input;
            }
        }
    };
    const load = Module._load;
    let playback;
    try {
        Module._load = function(id, ...args) { return id === "vscode" ? vscode : load.call(this, id, ...args); };
        const { Playback } = require("../out/playback");
        playback = new Playback({ info() {} }, () => undefined);
    } finally { Module._load = load; }

    t.after(() => playback.dispose());
    // Exercise the playback controls without rendering an editor cursor.
    playback.paintCursor = () => {};
    const done = playback.run({ setDecorations() {} }, {}, {}, "Codex", "Codex", () => true, () => {});
    const [speed, pause, skip, queueStatus] = buttons;
    const label = button => button.accessibilityInformation?.label ?? "";
    assert.ok([speed, pause, skip].every(button => button.visible));
    assert.equal(queueStatus.visible, false);
    assert.match(label(speed), /Owlr typing speed: 25 characters per second/);
    assert.match(label(pause), /Owlr playback is playing.*pause/);
    assert.match(label(skip), /Owlr playback.*skip to the result/);
    const choose = commands[buttons[0].command];
    assert.equal(playback.speedLabel, "25 chars/s");
    await choose(); // Cancel the picker.
    choice = 0;
    await choose();
    assert.equal(playback.speedLabel, "Auto");
    assert.match(label(speed), /Owlr typing speed: automatic/);
    workspaceValue = "auto";
    choice = 1;
    await choose(); // Cancel manual entry.
    input = "12";
    await choose();
    assert.equal(playback.speedLabel, "12 chars/s");
    assert.deepEqual(writes, [["charactersPerSecond", "auto", 1], ["charactersPerSecond", 12, 2]]);
    assert.match(label(speed), /Owlr typing speed: 12 characters per second/);
    commands[pause.command]();
    assert.match(label(pause), /Owlr playback is paused.*resume/);
    commands[pause.command]();
    assert.match(label(pause), /Owlr playback is playing.*pause/);
    commands[skip.command]();
    assert.equal(await done, true);
    assert.ok(buttons.every(button => !button.visible));
});

test("playback queue counter reflects pending edits, ignores duplicates, updates while paused, and clears when caught up", async t => {
    const commands = {}, buttons = [];
    const disposable = { dispose() {} };
    const subscribe = () => disposable;
    const vscode = {
        ConfigurationTarget: { Global: 1, Workspace: 2 },
        DecorationRangeBehavior: { ClosedClosed: 0 }, StatusBarAlignment: { Right: 2 }, ThemeColor: class {}, EventEmitter: class { dispose() {} },
        commands: { registerCommand(name, fn) { commands[name] = fn; return disposable; } },
        workspace: {
            registerTextDocumentContentProvider: subscribe, onDidChangeTextDocument: subscribe, onDidCloseTextDocument: subscribe,
            onDidChangeConfiguration: subscribe,
            getConfiguration: () => ({ get: () => "auto", inspect: () => ({}) })
        },
        window: {
            createTextEditorDecorationType: subscribe, onDidChangeVisibleTextEditors: subscribe,
            createStatusBarItem() { const button = { ...disposable, visible: false, show() { this.visible = true; }, hide() { this.visible = false; } }; buttons.push(button); return button; }
        }
    };
    const load = Module._load;
    let playback;
    let ReplayQueue;
    try {
        Module._load = function(id, ...args) { return id === "vscode" ? vscode : load.call(this, id, ...args); };
        delete require.cache[require.resolve("../out/playback")];
        const { Playback } = require("../out/playback");
        ({ ReplayQueue } = require("../out/replay-queue"));
        playback = new Playback({ info() {} }, () => undefined);
    } finally { Module._load = load; }

    t.after(() => playback.dispose());
    playback.paintCursor = () => {};
    const queue = new ReplayQueue(assert.fail, () => playback.refreshQueue());
    const [, pause, skip, queueStatus] = buttons;

    let firstDone;
    const firstStarted = new Promise(resolve => {
        queue.edit({ version: 1 }, { path: "a.ts", text: "1" }, 10, async () => {
            firstDone = playback.run({ setDecorations() {} }, {}, {}, "Codex", "Codex", () => true, () => {}, queue.waiting);
            resolve();
            await firstDone;
            return "a";
        });
    });

    await firstStarted;
    // Only current edit running -> counter hidden.
    assert.equal(queueStatus.visible, false);

    // Queue one edit -> singular text.
    const docB = { version: 2 };
    const reportB = { source: "Codex", group: "thread/turn", id: "b", effect: "update" };
    const second = queue.edit(docB, reportB, 10, async () => "b");
    assert.equal(queueStatus.visible, true);
    assert.match(queueStatus.text, /1 edit waiting/);
    assert.equal(queueStatus.tooltip, "1 edit is waiting behind the current replay");

    // Duplicate report for the same edit does not increment count.
    const dup = queue.edit(docB, { ...reportB, source: "Codex Desktop", id: "b-dup" }, 10, async () => "b");
    assert.match(queueStatus.text, /1 edit waiting/);

    // Pause playback and queue another distinct edit -> plural text updates while paused.
    commands[pause.command]();
    const third = queue.edit({ version: 3 }, { path: "c.ts", text: "3" }, 10, async () => "c");
    assert.equal(queueStatus.visible, true);
    assert.match(queueStatus.text, /2 edits waiting/);
    assert.equal(queueStatus.tooltip, "2 edits are waiting behind the current replay");

    // Ordinary non-edit append tasks do not affect count.
    const cleanup = queue.append(async () => {});
    assert.match(queueStatus.text, /2 edits waiting/);

    // Skip current replay -> drains remaining edits and hides counter when caught up.
    commands[skip.command]();
    await Promise.all([firstDone, second, dup, third, cleanup]);
    assert.equal(queueStatus.visible, false);
});

test("reduced motion toggles cleanly, cancels active playback, preserves manual speed and avoids redundant reveals", async t => {
    const commands = {}, buttons = [], writes = [];
    let change, workspaceValue;
    const settings = { charactersPerSecond: 42, maxSecondsPerEdit: null, reducedMotion: false };
    const disposable = { dispose() {} };
    const subscribe = () => disposable;
    const vscode = {
        ConfigurationTarget: { Global: 1, Workspace: 2 },
        DecorationRangeBehavior: { ClosedClosed: 0 }, StatusBarAlignment: { Right: 2 }, ThemeColor: class {}, EventEmitter: class { dispose() {} },
        commands: { registerCommand(name, fn) { commands[name] = fn; return disposable; } },
        workspace: {
            registerTextDocumentContentProvider: subscribe, onDidChangeTextDocument: subscribe, onDidCloseTextDocument: subscribe,
            onDidChangeConfiguration(fn) { change = fn; return disposable; },
            getConfiguration: () => ({
                get: key => settings[key],
                inspect: key => ({ workspaceValue: key === "reducedMotion" ? workspaceValue : undefined }),
                update(key, value, target) {
                    writes.push([key, value, target]);
                    settings[key] = value;
                    change({ affectsConfiguration: section => section === "owlr." + key });
                }
            })
        },
        window: {
            createTextEditorDecorationType: subscribe, onDidChangeVisibleTextEditors: subscribe,
            createStatusBarItem() { const button = { ...disposable, visible: false, show() { this.visible = true; }, hide() { this.visible = false; } }; buttons.push(button); return button; }
        }
    };
    const load = Module._load;
    let playback, needsReveal;
    try {
        Module._load = function(id, ...args) { return id === "vscode" ? vscode : load.call(this, id, ...args); };
        delete require.cache[require.resolve("../out/playback")];
        const mod = require("../out/playback");
        needsReveal = mod.needsReveal;
        playback = new mod.Playback({ info() {} }, () => undefined);
    } finally { Module._load = load; }

    t.after(() => playback.dispose());
    playback.paintCursor = () => {};
    assert.equal(playback.reducedMotion, false);
    assert.equal(playback.speedLabel, "42 chars/s");

    // Enabling reduced motion cancels an in-flight animated replay and preserves manual speed.
    const active = playback.run({ setDecorations() {} }, {}, {}, "Codex", "Codex", () => true, () => {});
    assert.equal(buttons[1].visible, true);
    await commands["owlr.toggleReducedMotion"]();
    assert.equal(await active, false);
    assert.equal(playback.reducedMotion, true);
    assert.equal(playback.speedLabel, "42 chars/s");
    assert.equal(settings.charactersPerSecond, 42);
    assert.ok(buttons.every(button => !button.visible));

    // Toggling off respects workspace scope when set and still preserves manual speed.
    workspaceValue = true;
    await commands["owlr.toggleReducedMotion"]();
    assert.equal(playback.reducedMotion, false);
    assert.equal(playback.speedLabel, "42 chars/s");
    assert.deepEqual(writes, [["reducedMotion", true, 1], ["reducedMotion", false, 2]]);

    // needsReveal suppresses redundant reveals when the edited range is already on screen.
    const range = (start, end) => ({
        start, end,
        contains: other => start <= other.start && end >= other.end
    });
    assert.equal(needsReveal([], range(2, 4)), true);
    assert.equal(needsReveal([range(0, 20)], range(2, 4)), false);
    assert.equal(needsReveal([range(10, 20)], range(2, 4)), true);
    assert.equal(needsReveal([range(0, 3)], range(2, 4)), true);
});
