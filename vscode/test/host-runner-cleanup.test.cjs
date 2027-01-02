const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const hostDir = path.resolve(__dirname, "host");

function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return Boolean(err && err.code === "EPERM");
    }
}

function writeFakeEditor(dir) {
    const helperScript = path.join(dir, "stubborn-helper.cjs");
    fs.writeFileSync(
        helperScript,
        [
            'const fs = require("node:fs");',
            'process.on("SIGTERM", () => {});',
            'fs.writeFileSync(process.env.OWLR_HELPER_PID_FILE, String(process.pid));',
            "setInterval(() => {}, 1000);",
            "",
        ].join("\n")
    );

    const editorScript = path.join(dir, "fake-editor.cjs");
    fs.writeFileSync(
        editorScript,
        [
            "#!/usr/bin/env node",
            'const { spawn } = require("node:child_process");',
            `const helper = spawn(process.execPath, [${JSON.stringify(helperScript)}], { stdio: "ignore" });`,
            "helper.unref();",
            'process.on("SIGTERM", () => process.exit(0));',
            "setInterval(() => {}, 1000);",
            "",
        ].join("\n"),
        { mode: 0o755 }
    );

    const cliStub = path.join(dir, "owlr-stub");
    fs.writeFileSync(cliStub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return { editorScript, cliStub };
}

function waitForFile(filePath, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const tick = () => {
            if (fs.existsSync(filePath)) {
                const raw = fs.readFileSync(filePath, "utf8").trim();
                if (raw) return resolve(raw);
            }
            if (Date.now() >= deadline) {
                return reject(new Error(`Timed out waiting for ${filePath}`));
            }
            setTimeout(tick, 25);
        };
        tick();
    });
}

test(
    "host runners kill SIGTERM-ignoring process-group helpers on timeout even after editor exits",
    { skip: process.platform === "win32" },
    () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "owlr-host-cleanup-"));
        try {
            const { editorScript, cliStub } = writeFakeEditor(tmp);
            for (const runner of ["run.cjs", "run-attribution.cjs"]) {
                const helperPidFile = path.join(tmp, `${runner}.helper.pid`);
                const res = spawnSync(process.execPath, [path.join(hostDir, runner)], {
                    env: {
                        ...process.env,
                        VSCODE_EXECUTABLE: editorScript,
                        OWLR_CLI_PATH: cliStub,
                        OWLR_HELPER_PID_FILE: helperPidFile,
                        OWLR_HOST_TIMEOUT_MS: "500",
                        OWLR_HOST_KILL_GRACE_MS: "250",
                    },
                    encoding: "utf8",
                    timeout: 15_000,
                });

                assert.notEqual(res.status, 0, `${runner} should fail on timeout`);
                assert.ok(fs.existsSync(helperPidFile), `${runner} should have launched helper`);
                const helperPid = Number(fs.readFileSync(helperPidFile, "utf8").trim());
                assert.ok(Number.isInteger(helperPid) && helperPid > 0, `${runner} helper pid valid`);
                assert.equal(
                    isAlive(helperPid),
                    false,
                    `${runner} must terminate SIGTERM-ignoring helper ${helperPid} before exiting`
                );
            }
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }
);

test(
    "run.cjs finishes bounded process-group SIGKILL before exiting on SIGTERM",
    { skip: process.platform === "win32" },
    async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "owlr-host-sig-"));
        let helperPid = null;
        try {
            const { editorScript, cliStub } = writeFakeEditor(tmp);
            const helperPidFile = path.join(tmp, "sig.helper.pid");
            const runner = spawn(process.execPath, [path.join(hostDir, "run.cjs")], {
                env: {
                    ...process.env,
                    VSCODE_EXECUTABLE: editorScript,
                    OWLR_CLI_PATH: cliStub,
                    OWLR_HELPER_PID_FILE: helperPidFile,
                    OWLR_HOST_TIMEOUT_MS: "30000",
                    OWLR_HOST_KILL_GRACE_MS: "250",
                },
                stdio: ["ignore", "pipe", "pipe"],
            });

            helperPid = Number(await waitForFile(helperPidFile));
            assert.equal(isAlive(helperPid), true, "helper should be running before SIGTERM");

            const exited = new Promise(resolve => runner.once("exit", (code, signal) => resolve({ code, signal })));
            runner.kill("SIGTERM");
            const result = await exited;

            assert.equal(result.code, 1, "run.cjs should exit 1 on SIGTERM");
            assert.equal(
                isAlive(helperPid),
                false,
                `run.cjs must wait for SIGKILL cleanup of helper ${helperPid} before exiting`
            );
        } finally {
            if (helperPid && isAlive(helperPid)) {
                try { process.kill(helperPid, "SIGKILL"); } catch { /* already gone */ }
            }
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    }
);
