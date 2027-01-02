"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const runner = path.resolve(__dirname, "host/run.cjs");
const repoRoot = path.resolve(__dirname, "../..");
const exe = process.platform === "win32" ? "owlr.exe" : "owlr";
const debugCli = path.join(repoRoot, "target/debug", exe);

function ensureDebugCli(t) {
    if (fs.existsSync(debugCli)) return;
    fs.mkdirSync(path.dirname(debugCli), { recursive: true });
    fs.writeFileSync(debugCli, "stub");
    t.after(() => fs.rmSync(debugCli, { force: true }));
}

function makeFakeEditor(t, body) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owlr-fake-editor-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (process.platform === "win32") {
        const js = path.join(dir, "editor.cjs");
        const cmd = path.join(dir, "editor.cmd");
        fs.writeFileSync(js, body);
        fs.writeFileSync(cmd, `@"${process.execPath}" "${js}" %*\r\n`);
        return cmd;
    }
    const script = path.join(dir, "editor");
    fs.writeFileSync(script, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    return script;
}

test("host runner exits 0 when the editor logs done with no failures", t => {
    ensureDebugCli(t);
    const fake = makeFakeEditor(t, `
        const fs = require("node:fs");
        fs.writeFileSync(process.env.OWLR_TEST_LOG, "ok   sample\\ndone\\n");
    `);
    const res = spawnSync(process.execPath, [runner], {
        env: { ...process.env, VSCODE_EXECUTABLE: fake },
        encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /^ok   sample$/m);
    assert.match(res.stdout, /^done$/m);
});

test("host runner propagates non-zero exit when log contains FAIL even if editor exits 0", t => {
    ensureDebugCli(t);
    const fake = makeFakeEditor(t, `
        const fs = require("node:fs");
        fs.writeFileSync(process.env.OWLR_TEST_LOG, "FAIL broken assertion\\n     expected 1 to equal 2\\ndone\\n");
    `);
    const res = spawnSync(process.execPath, [runner], {
        env: { ...process.env, VSCODE_EXECUTABLE: fake },
        encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stdout, /^FAIL broken assertion$/m);
});

test("host runner terminates hung editor on timeout and exits non-zero", t => {
    ensureDebugCli(t);
    const fake = makeFakeEditor(t, `
        setTimeout(() => {}, 30_000);
    `);
    const res = spawnSync(process.execPath, [runner], {
        env: { ...process.env, VSCODE_EXECUTABLE: fake, OWLR_HOST_TIMEOUT_MS: "250" },
        encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /timed out after 250ms/i);
});
