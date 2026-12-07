const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const clients = require("../out/local-clients");

test("Send to routes the captured selection only to the client chosen by the user", async t => {
    const clipboard = [], commands = [], menu = [];
    const selection = { start: { line: 2, character: 1 }, end: { line: 2, character: 6 }, isEqual: s => s === selection };
    const editor = { selections: [selection], document: { uri: { scheme: "file" }, version: 1, getText: () => "a & b" } };
    let choose, send;
    const vscode = {
        workspace: { isTrusted: true, asRelativePath: () => "file.ts" },
        extensions: { getExtension: id => id === "openai.chatgpt" ? { isActive: true } : undefined },
        window: {
            activeTextEditor: editor, showInformationMessage() {},
            onDidStartTerminalShellExecution() {}, onDidEndTerminalShellExecution() {}, onDidCloseTerminal() {},
            showQuickPick(items) { menu.push(items.map(i => i.label)); return choose(items); }
        },
        commands: { registerCommand(_id, run) { send = run; }, getCommands: () => ["chatgpt.addToThread"],
            executeCommand(id) { commands.push(id); } },
        env: { clipboard: { writeText(text) { clipboard.push(text); } } }
    };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    const { registerSendTo } = require("../out/send-to");
    mock.mock.restore();
    t.mock.method(clients, "localClients", async () => [
        { agent: "claude-code", kind: "CLI" }, { agent: "codex", kind: "Desktop", running: true }
    ]);
    registerSendTo({ subscriptions: [] });
    choose = () => undefined;
    await send();
    assert.deepEqual(menu[0], ["Codex · VS Code", "Claude Code · CLI", "Codex · Desktop"]);
    assert.deepEqual(clipboard, []);
    assert.deepEqual(commands, []);
    choose = items => items[0];
    await send();
    assert.deepEqual(commands, ["chatgpt.addToThread"]);
    assert.deepEqual(clipboard, []);
    choose = items => items[2];
    await send();
    assert.deepEqual(clipboard, ["file.ts:3:2–3:7\na & b"]);
    choose = items => { editor.document.version++; return items[0]; };
    await send();
    assert.equal(clipboard.length, 2);
    assert.deepEqual(commands, ["chatgpt.addToThread"]);
});
