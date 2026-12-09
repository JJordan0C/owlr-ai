const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { CodexOrigins } = require("../out/codex-origin");
const { MAIN, Tracker } = require("../out/follow");

test("lifecycle, patch and preview identify two workers on the same file", async () => {
    const origins = new CodexOrigins({ request: async (_method, { threadId }) => ({
        thread: { id: threadId, sessionId: threadId, parentThreadId: "s",
            source: { subAgent: { thread_spawn: { agent_path: "/root/worker_" + threadId } } } }
    }) });
    const follow = new Tracker({ agent: "codex", session: "s", subagent: "b" });
    for (const id of ["a", "b"]) {
        const event = { session_id: "s", agent_id: id, agent_type: "worker", turn_id: id + "-turn" };
        const start = await origins.frame({ ...event, kind: "lifecycle", phase: "subagentStart" });
        follow.observe(start, { kind: start.kind, title: start.title });
        assert.equal(follow.threadName(follow.entry("codex", "s", id)), "worker_" + id);
        assert.equal(origins.fromThread(origins.childThread(id)).session, "s");
        const edit = await origins.frame({ session_id: "s", turn_id: event.turn_id });
        follow.observe(edit, { file: "shared.rs" });
        assert.equal(follow.accept(edit), id === "b");
        assert.deepEqual(await origins.frame({ kind: "preview", thread_id: id, session_id: "s" }), start);
        const stop = await origins.frame({ ...event, kind: "lifecycle", phase: "subagentStop" });
        follow.observe(stop, { ended: true });
        assert.equal(follow.entry("codex", "s", id).ended, true);
    }
    assert.equal(follow.sessions().length, 1);
});

test("Desktop metadata, legacy previews and unattributed patches agree on session identity", async () => {
    const id = "01999999-1234-7123-abcd-000000000001";
    const transcript = path.resolve("rollout-2026-12-07-" + id + ".jsonl");
    const thread = { id, parentThreadId: "intermediate", sessionId: "root", path: transcript, agentRole: "reviewer", agentNickname: "Ada" };
    const requests = [];
    const origins = new CodexOrigins({ request: async (method, params) => {
        requests.push(method);
        assert.equal(params.threadId, id);
        return { thread };
    } });
    const child = await origins.frame({ kind: "preview", session_id: id });
    assert.equal(child.session, "root");
    assert.equal(child.subagent, id);
    assert.equal(child.title, "Ada");
    assert.deepEqual(child, origins.fromThread(thread));
    assert.deepEqual(await origins.frame({ kind: "preview", thread_id: id }), child);
    const hook = { session_id: "root", turn_id: "another-turn", transcript_path: transcript };
    assert.deepEqual(await origins.frame(hook), child);
    assert.deepEqual(await origins.frame({ session_id: "root", turn_id: hook.turn_id }), child);
    assert.equal(requests.length, 2);
    const other = await origins.frame({ ...hook, turn_id: "unknown", transcript_path: path.join("elsewhere", path.basename(transcript)) });
    assert.ok(other.sessionOnly);
    assert.ok((await origins.frame({ ...hook, session_id: "unrelated" })).sessionOnly);
    const tracker = new Tracker({ agent: "codex", session: "root", subagent: MAIN });
    assert.ok(!tracker.accept(other));
    tracker.setTarget({ agent: "codex", session: "root" });
    assert.ok(tracker.accept(other));
    tracker.setTarget("auto");
    assert.ok(!tracker.accept(other));
    assert.ok(!tracker.observe(other));
});

test("a regular fork stays a main thread and an unavailable lookup is retried", async () => {
    let attempts = 0;
    const origins = new CodexOrigins({ request: async () => {
        if (++attempts === 1) throw Error("not persisted yet");
        return { thread: { id: "fork", sessionId: "s", parentThreadId: null } };
    } });
    const preview = { kind: "preview", thread_id: "fork", session_id: "s" };
    assert.ok((await origins.frame(preview)).sessionOnly);
    assert.deepEqual(await origins.frame(preview), { agent: "codex", session: "s" });
    assert.deepEqual(await origins.frame({ ...preview, thread_id: "s" }), { agent: "codex", session: "s" });
    assert.equal(attempts, 2);
});

test("Desktop replays each selected worker's edit to a shared file once", { timeout: 5000 }, async t => {
    const Module = require("node:module");
    const fs = require("node:fs");
    const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "owlr-desktop-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, ".codex"));
    fs.writeFileSync(path.join(root, ".codex", "hooks.json"), "{}");
    let changed;
    const watcher = { onDidChange(fn) { changed = fn; }, onDidCreate() {}, onDidDelete() {}, dispose() {} };
    const sibling = path.join(path.dirname(root), "other");
    const vscode = { RelativePattern: class {}, workspace: {
        createFileSystemWatcher: () => watcher,
        getWorkspaceFolder: uri => ({ uri: { fsPath: path.dirname(uri.fsPath) } })
    } };
    const load = Module._load;
    const mock = t.mock.method(Module, "_load", function(id, ...args) {
        return id === "vscode" ? vscode : load.call(this, id, ...args);
    });
    const { followDesktop, approvedHook } = require("../out/desktop");
    mock.mock.restore();

    const globalFile = path.join(root, "user", "hooks.json");
    const exe = require("../out/cli").installedCli().replaceAll("\\", "/");
    const hook = { enabled: true, trustStatus: "trusted", eventName: "postToolUse",
        command: `"${exe}" hook --agent codex --editor`, sourcePath: globalFile };
    const sources = [path.join(root, ".codex/hooks.json"), globalFile];
    assert.equal(approvedHook(hook, sources), true);
    assert.equal(approvedHook({ ...hook, trustStatus: "untrusted" }, sources), false);
    assert.equal(approvedHook({ ...hook, enabled: false }, sources), false);
    assert.equal(approvedHook({ ...hook, command: "another hook --agent codex --editor" }, sources), false);
    assert.equal(approvedHook(hook, [sources[0]]), false);

    const rootThread = { id: "s", sessionId: "s", originator: "Codex Desktop" };
    const children = ["a", "b"].map(id => ({ id, parentThreadId: "s", sessionId: id, originator: null }));
    for (const selection of [{ agent: "codex", session: "s" }, { agent: "codex", session: "s", subagent: "b" }]) {
        const file = path.join(selection.subagent ? sibling : root, "shared.rs");
        const edits = [];
        let finish;
        const complete = new Promise(resolve => { finish = resolve; });
        const errors = [];
        const client = { async request(method, p) {
            if (method === "hooks/list") return { data: [{ hooks: [{ enabled: true, trustStatus: "trusted",
                eventName: "postToolUse", command: "owlr hook --agent codex --editor", sourcePath: path.join(root, ".codex/hooks.json") }] }] };
            if (method === "thread/list") {
                assert.ok(p.sourceKinds.includes("subAgentThreadSpawn"));
                return { data: [children[0], rootThread] };
            }
            assert.equal(method, "thread/items/list");
            if (p.threadId === "s") finish();
            if (p.threadId === "s" || p.turnId) return { data: [], nextCursor: null };
            const row = { item: { id: "edit", type: "fileChange", status: "completed", changes: [{ path: path.relative(root, file), kind: { type: "add" } }] },
                turnId: p.threadId + "-turn", completedAtMs: Date.now() };
            return { data: [row, row], nextCursor: null };
        } };
        const origins = new CodexOrigins(client);
        const tracker = new Tracker(selection);
        const desktop = followDesktop({}, root, client, () => true, thread => tracker.accept(origins.fromThread(thread)),
            (_change, thread, group, itemId) => edits.push([thread.id, group, itemId]), message => { errors.push(message); finish(); }, () => children);
        try {
            changed({ scheme: "file", fsPath: file });
            await complete;
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(errors, []);
            assert.deepEqual(edits, selection.subagent ? [["b", "b/b-turn", "edit"]] : [["a", "a/a-turn", "edit"], ["b", "b/b-turn", "edit"]]);
        } finally { desktop.dispose(); }
    }
});
