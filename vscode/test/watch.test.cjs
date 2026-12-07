const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { once, EventEmitter } = require("node:events");
const { watchVsCodeSetting } = require("../out/watch");

test("the extension loads a saved pause and observes user switches while open", async t => {
    const home = mkdtempSync(path.join(tmpdir(), "owlr-watch-"));
    const directory = path.join(home, ".owlr");
    mkdirSync(directory);
    const marker = path.join(directory, "vscode-watch.off");
    writeFileSync(marker, "");
    const events = new EventEmitter();
    const states = [];
    const subscription = watchVsCodeSetting(enabled => {
        states.push(enabled);
        events.emit("change", enabled);
    }, home);
    t.after(() => {
        subscription.dispose();
        rmSync(home, { recursive: true, force: true });
    });
    assert.deepEqual(states, [false]);
    // The production watcher lets Node exit. Keep the test alive until events arrive.
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 5000);
    t.after(() => clearTimeout(deadline));
    const next = () => once(events, "change", { signal: controller.signal });
    const resumed = next();
    unlinkSync(marker);
    assert.deepEqual(await resumed, [true]);
    const paused = next();
    writeFileSync(marker, "");
    assert.deepEqual(await paused, [false]);
    assert.deepEqual(states, [false, true, false]);
});
