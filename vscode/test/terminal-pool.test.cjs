const test = require("node:test");
const assert = require("node:assert/strict");
const { TerminalPool } = require("../out/terminal-pool");

// A tab that runs until the test finishes its command.
function tabs() {
    const created = [];
    const finish = new Map();
    const create = (index, wake) => {
        const tab = { index, wake, claimed: false, typing: false, ran: [], ended: [], disposed: false,
            endSession(id) { this.ended.push(id); },
            get idle() { return !this.claimed && !this.typing; },
            run(command, reply) {
                this.claimed = true;
                this.ran.push(command);
                return new Promise(resolve => finish.set(command, async () => {
                    await reply({ exit: 0 });
                    this.claimed = false;
                    resolve();
                }));
            },
            dispose() { this.disposed = true; } };
        created.push(tab);
        return tab;
    };
    return { created, create, done: async command => { await finish.get(command)(); await new Promise(setImmediate); } };
}

function recorder() {
    const replies = [];
    return { replies, reply: command => async message => { replies.push([command, message]); } };
}

test("the end of a queued session follows its job to the tab that actually runs it", async () => {
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => 2);
    const reply = async () => {};
    void pool.run("one", reply, "a");
    void pool.run("two", reply, "b");
    await pool.run("three", reply, "c");
    pool.endSession("c");
    await done("two");
    assert.deepEqual(created[1].ran, ["two", "three"]);
    assert.deepEqual(created[1].ended, ["c", "c"]);
    await done("three");
    await done("one");
    pool.dispose();
});

test("commands share the first idle tab and queue beyond the limit", async () => {
    let limit = 2;
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => limit);
    const { replies, reply } = recorder();
    const run = command => pool.run(command, reply(command));

    void run("one");
    void run("two");
    void run("three");
    void run("four");
    await new Promise(setImmediate);
    assert.deepEqual(created.map(t => t.ran), [["one"], ["two"]]);
    assert.deepEqual(replies, [["three", { queued: 1 }], ["four", { queued: 2 }]]);

    // A freed tab takes the oldest waiting command.
    await done("two");
    assert.deepEqual(created.map(t => t.ran), [["one"], ["two", "three"]]);
    // A new command does not jump ahead of those already waiting.
    void run("five");
    await new Promise(setImmediate);
    assert.deepEqual(replies.at(-1), ["five", { queued: 2 }]);
    await done("one");
    assert.deepEqual(created.map(t => t.ran), [["one", "four"], ["two", "three"]]);

    // A lowered limit lets running commands finish but starts nothing beyond it.
    limit = 1;
    await done("three");
    assert.deepEqual(created.map(t => t.ran), [["one", "four"], ["two", "three"]]);
    await done("four");
    assert.deepEqual(created.map(t => t.ran), [["one", "four", "five"], ["two", "three"]]);
    await done("five");

    // Sequential commands always return to the first tab and its state.
    limit = 3;
    void run("six");
    await new Promise(setImmediate);
    await done("six");
    void run("seven");
    await new Promise(setImmediate);
    assert.equal(created.length, 2);
    assert.deepEqual(created[0].ran.slice(-2), ["six", "seven"]);
    await done("seven");
});

test("a higher limit starts the oldest waiting commands while a tab stays busy", async () => {
    let limit = 1;
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => limit);
    const { replies, reply } = recorder();
    const run = (command, session) => pool.run(command, reply(command), session);

    void run("one");
    void run("two", "b");
    void run("three");
    void run("four");
    await new Promise(setImmediate);
    pool.endSession("b");
    assert.deepEqual(replies, [["two", { queued: 1 }], ["three", { queued: 2 }], ["four", { queued: 3 }]]);

    // "one" keeps running. A limit of 2 starts only the oldest waiting command.
    limit = 2;
    pool.wake();
    await new Promise(setImmediate);
    assert.deepEqual(created.map(t => t.ran), [["one"], ["two"]]);
    assert.deepEqual(created[1].ended, ["b"]);
    // Nothing starts twice and a new command still waits behind older ones.
    pool.wake();
    void run("five");
    await new Promise(setImmediate);
    assert.deepEqual(created.map(t => t.ran), [["one"], ["two"]]);
    assert.deepEqual(replies.at(-1), ["five", { queued: 3 }]);

    // Back at 1, both commands finish and the next starts only below the limit.
    limit = 1;
    pool.wake();
    await done("two");
    assert.deepEqual(replies.at(-1), ["two", { exit: 0 }]);
    assert.deepEqual(created.map(t => t.ran), [["one"], ["two"]]);
    await done("one");
    assert.deepEqual(created.map(t => t.ran), [["one", "three"], ["two"]]);

    // A larger increase starts several waiting commands in order.
    limit = 3;
    pool.wake();
    await new Promise(setImmediate);
    assert.deepEqual(created.map(t => t.ran), [["one", "three"], ["two", "four"], ["five"]]);
    for (const command of ["three", "four", "five"]) await done(command);

    // A closed pool starts nothing.
    limit = 1;
    void run("six");
    void run("seven");
    await new Promise(setImmediate);
    pool.dispose();
    limit = 2;
    pool.wake();
    await new Promise(setImmediate);
    assert.deepEqual(created.map(t => t.ran), [["one", "three", "six"], ["two", "four"], ["five"]]);
    assert.deepEqual(replies.at(-1), ["seven", { error: "Agent terminal closed" }]);
});

test("a tab the user frees wakes the queue and disposal answers waiting commands", async () => {
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => 1);
    const { replies, reply } = recorder();
    void pool.run("first", reply("first"));
    await done("first");
    created[0].typing = true;
    void pool.run("second", reply("second"));
    await new Promise(setImmediate);
    assert.deepEqual(replies.at(-1), ["second", { queued: 1 }]);
    created[0].typing = false;
    created[0].wake();
    await new Promise(setImmediate);
    assert.deepEqual(created[0].ran, ["first", "second"]);

    void pool.run("third", reply("third"));
    await new Promise(setImmediate);
    pool.dispose();
    await new Promise(setImmediate);
    assert.deepEqual(replies.at(-1), ["third", { error: "Agent terminal closed" }]);
    assert.ok(created[0].disposed);
    await pool.run("late", reply("late"));
    assert.deepEqual(replies.at(-1), ["late", { error: "Agent terminal closed" }]);
});

test("the waiting queue stops at its limit and accepts a job again once a slot frees", async () => {
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => 1);
    const { replies, reply } = recorder();
    const run = command => pool.run(command, reply(command));
    void run("busy");
    const queued = Array.from({ length: 32 }, (_, i) => `job${i + 1}`);
    for (const command of queued) void run(command);
    await run("rejected");
    assert.deepEqual(replies.at(-2), ["job32", { queued: 32 }]);
    assert.deepEqual(replies.at(-1), ["rejected", { error: "Too many queued terminal commands" }]);

    // Freeing one slot makes room for one more job, behind the 32 already waiting.
    await done("busy");
    await run("late");
    assert.deepEqual(replies.at(-1), ["late", { queued: 32 }]);
    for (const command of [...queued, "late"]) await done(command);
    assert.deepEqual(created[0].ran, ["busy", ...queued, "late"]);
    assert.ok(!replies.some(([command, message]) => command === "rejected" && !message.error));
    pool.dispose();
});

test("a queued command whose reply fails leaves no unhandled rejection and frees its tab", async () => {
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => 1);
    const { replies, reply } = recorder();
    void pool.run("first", reply("first"));
    // The listener went away while "second" was waiting.
    const lost = async message => { if (!message.queued) throw new Error("write EPIPE"); };
    created[0].run = (run => async function(command, send) {
        if (command !== "second") return run.call(this, command, send);
        this.ran.push(command);
        await send({ started: true });
    })(created[0].run);
    void pool.run("second", lost);
    void pool.run("third", reply("third"));
    await done("first");
    assert.deepEqual(created[0].ran, ["first", "second", "third"]);
    await done("third");
    assert.deepEqual(replies.at(-1), ["third", { exit: 0 }]);
    pool.dispose();
});
