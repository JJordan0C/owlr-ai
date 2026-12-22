const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

// Stands in for the parts of the extension these tests do not exercise.
// Calls, `new` and property reads all return it again.
const inert = new Proxy(function() {}, { get: () => inert, apply: () => inert, construct: () => inert });

// Activates the extension in two folders whose listeners are fake processes and
// whose agent terminals are fake tabs. Besides the terminal pools, only the follow
// state is real: the status asks it when to update.
function fixture(t) {
    let limit = 1, changeSettings, changeFolders;
    const folder = dir => ({ uri: { scheme: "file", fsPath: dir, toString: () => "file:" + dir } });
    const workspace = {
        isTrusted: true, workspaceFolders: [folder("/one"), folder("/two")],
        getConfiguration: () => ({ get: (key, fallback) => key === "agentTerminals" ? limit : fallback }),
        createFileSystemWatcher: inert, onDidSaveTextDocument: inert, onDidChangeTextDocument: inert,
        onDidChangeConfiguration(fn) { changeSettings = fn; },
        onDidChangeWorkspaceFolders(fn) { changeFolders = fn; }
    };
    const vscode = { workspace, env: { uriScheme: "vscode" }, window: inert, commands: inert, ThemeColor: inert, OverviewRulerLane: inert };
    const listeners = new Map();
    // Each listener lists its folder's tabs and the commands that reached them. Its stdin
    // keeps the replies and, like a real stream, rejects those written after ending it.
    function spawn(_exe, _args, { cwd }) {
        const stdin = { ended: false, replies: [], afterEnd: [], on() {}, end() { this.ended = true; },
            write(line, done) {
                (this.ended ? this.afterEnd : this.replies).push(JSON.parse(line));
                done(this.ended ? new Error("write after end") : undefined);
            } };
        const listener = Object.assign(new EventEmitter(), { stdin, stdout: new PassThrough(), stderr: new EventEmitter(), started: [], tabs: [] });
        listeners.set(cwd, listener);
        return listener;
    }
    // A command keeps its tab until the test finishes it. `wake` is what a tab calls
    // when the user frees it.
    class AgentTerminal {
        constructor(root, _owner, _index, wake) {
            Object.assign(this, { listener: listeners.get(root), idle: true, wake });
            this.listener.tabs.push(this);
        }
        async run(command, reply) {
            this.idle = false;
            this.listener.started.push(command);
            try {
                await reply({ started: true });
                await new Promise(resolve => { this.finish = resolve; });
                await reply({ exit: 0 });
            } finally { this.idle = true; }
        }
        endSession() {}
        dispose() {}
    }
    const mocks = { vscode, "node:child_process": { spawn }, "node:fs/promises": { realpath: async dir => dir }, "./terminal": { AgentTerminal } };
    const real = ["./terminal-pool", "./follow"];
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return mocks[id] ?? (id.startsWith("./") && !real.includes(id) ? inert : load.call(this, id, ...args));
    });
    delete require.cache[require.resolve("../out/extension")];
    const { activate } = require("../out/extension");
    mock.mock.restore();
    activate({ extensionPath: "", subscriptions: [], workspaceState: { get: (_, fallback) => fallback } });
    return {
        listener: dir => listeners.get(dir),
        send(dir, command) { listeners.get(dir).stdout.write("TERM " + JSON.stringify({ request: command, command, agent: "codex" }) + "\n"); },
        remove(dir) {
            const removed = workspace.workspaceFolders.filter(f => f.uri.fsPath === dir);
            workspace.workspaceFolders = workspace.workspaceFolders.filter(f => f.uri.fsPath !== dir);
            changeFolders({ added: [], removed });
        },
        add(dir) {
            const added = [folder(dir)];
            workspace.workspaceFolders = [...workspace.workspaceFolders, ...added];
            changeFolders({ added, removed: [] });
        },
        setLimit(n) {
            limit = n;
            changeSettings({ affectsConfiguration: section => section === "owlr.agentTerminals" });
        }
    };
}

test("a higher limit starts waiting commands in open folders but not in a removed one that is still closing", async t => {
    const f = fixture(t);
    await new Promise(setImmediate);
    // With one tab per agent, A runs in both folders while B and C wait.
    for (const dir of ["/one", "/two"]) for (const command of ["A", "B", "C"]) f.send(dir, command);
    await new Promise(setImmediate);
    const [one, two] = ["/one", "/two"].map(f.listener);
    assert.deepEqual([one.started, two.started], [["A"], ["A"]]);

    // The listener of the removed folder has not closed yet when the limit increases.
    f.remove("/one");
    assert.ok(one.stdin.ended);
    f.setLimit(2);
    await new Promise(setImmediate);
    assert.deepEqual(one.started, ["A"]);
    assert.deepEqual(one.stdin.afterEnd, []);
    // The open folder starts its oldest waiting command.
    assert.deepEqual(two.started, ["A", "B"]);
});

test("a command that finishes while its removed folder is closing starts nothing there", async t => {
    const f = fixture(t);
    await new Promise(setImmediate);
    for (const dir of ["/one", "/two"]) for (const command of ["A", "B", "C"]) f.send(dir, command);
    await new Promise(setImmediate);
    const [one, two] = ["/one", "/two"].map(f.listener);

    // A ends in both folders after the removal, before the removed listener closes.
    f.remove("/one");
    assert.ok(one.stdin.ended);
    for (const { tabs } of [one, two]) tabs[0].finish();
    await new Promise(setImmediate);
    assert.deepEqual(one.started, ["A"]);
    assert.deepEqual(one.stdin.afterEnd, []);
    assert.deepEqual(two.started, ["A", "B"]);

    // Neither a tab the user frees nor the cleanup on close revives the queue.
    one.tabs[0].wake();
    one.emit("close");
    await new Promise(setImmediate);
    assert.deepEqual(one.started, ["A"]);
    assert.deepEqual(one.stdin.afterEnd, []);
    // The waiting commands got their answer while the listener could still pass it on.
    assert.deepEqual(one.stdin.replies.filter(reply => reply.error), ["B", "C"].map(terminal => ({ terminal, error: "Agent terminal closed" })));

    // The open folder keeps its order. A folder added again starts with an empty queue.
    two.tabs[0].finish();
    f.add("/one");
    await new Promise(setImmediate);
    assert.deepEqual(two.started, ["A", "B", "C"]);
    const again = f.listener("/one");
    assert.notEqual(again, one);
    f.send("/one", "D");
    await new Promise(setImmediate);
    assert.deepEqual([one.started, again.started], [["A"], ["D"]]);
});

test("a command still running when its removed folder closes does not write a late reply", async t => {
    const f = fixture(t);
    await new Promise(setImmediate);
    f.send("/one", "A");
    f.send("/one", "B");
    await new Promise(setImmediate);
    const one = f.listener("/one");
    // B came from the queue, so nothing awaits its result.
    one.tabs[0].finish();
    await new Promise(setImmediate);
    assert.deepEqual(one.started, ["A", "B"]);
    f.remove("/one");
    one.emit("close");
    one.tabs[0].finish();
    await new Promise(setImmediate);
    assert.deepEqual(one.stdin.afterEnd, []);
});
