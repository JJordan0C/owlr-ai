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
    // Each listener lists the commands that reached a tab of its folder. Its stdin
    // keeps what the extension writes after ending it.
    function spawn(_exe, _args, { cwd }) {
        const stdin = { ended: false, afterEnd: [], on() {}, end() { this.ended = true; },
            write(line, done) { if (this.ended) this.afterEnd.push(JSON.parse(line)); done(); } };
        const listener = Object.assign(new EventEmitter(), { stdin, stdout: new PassThrough(), stderr: new EventEmitter(), started: [] });
        listeners.set(cwd, listener);
        return listener;
    }
    // A command keeps its tab after reporting that it started.
    class AgentTerminal {
        constructor(root) { this.root = root; this.idle = true; }
        async run(command, reply) {
            this.idle = false;
            listeners.get(this.root).started.push(command);
            await reply({ started: true });
            await new Promise(() => {});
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
