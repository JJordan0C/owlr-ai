const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createProcessCleaner } = require("./process-group.cjs");

const executable = process.env.VSCODE_EXECUTABLE;
if (!executable) throw Error("Set VSCODE_EXECUTABLE to the VS Code program.");
const extension = path.resolve(__dirname, "../..");
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "owlr-blame-")));
const at = (...parts) => path.join(dir, ...parts);
for (const name of ["harness", "user/User", "workspace", "home"]) fs.mkdirSync(at(name), { recursive: true });
fs.writeFileSync(at("harness/package.json"), JSON.stringify({ name: "owlr-blame-harness", publisher: "local", version: "0.0.1",
    engines: { vscode: "^1.95.0" }, activationEvents: ["*"], main: "activation.js" }));
fs.writeFileSync(at("harness/activation.js"), "exports.activate = context => context;");
fs.writeFileSync(at("user/User/settings.json"), JSON.stringify({
    "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoCheckUpdates": false,
    "workbench.startupEditor": "none", "workbench.editor.enablePreview": false
}));
const env = { ...process.env, HOME: at("home"), USERPROFILE: at("home"),
    OWLR_TEST_LOG: at("result.log"), OWLR_EXTENSION: extension };
for (const name of Object.keys(env)) if (/^(ELECTRON_|VSCODE_|CLAUDE_CODE|OWLR_PORT)/.test(name)) delete env[name];
const linuxFlags = process.platform === "linux"
    ? ["--disable-gpu", ...(process.env.CI ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])]
    : [];
const detached = process.platform !== "win32";
const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
const child = spawn(executable, [at("workspace"), "--extensionDevelopmentPath=" + at("harness"),
    "--extensionTestsPath=" + path.join(__dirname, "attribution.cjs"), "--user-data-dir=" + at("user"),
    "--extensions-dir=" + at("extensions"), "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes",
    "--use-inmemory-secretstorage", ...linuxFlags], { env, detached, shell, stdio: ["ignore", "ignore", "inherit"] });
let timedOut = false;
let interrupted = false;
let cleaned = false;
const rawKillGrace = Number(process.env.OWLR_HOST_KILL_GRACE_MS);
const killGraceMs = Number.isFinite(rawKillGrace) && rawKillGrace > 0 ? rawKillGrace : 2000;
const cleaner = createProcessCleaner(child, { detached, killGraceMs });
function cleanupDir() {
    if (cleaned) return;
    cleaned = true;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
const rawTimeout = Number(process.env.OWLR_HOST_TIMEOUT_MS);
const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 60_000;
const deadline = setTimeout(() => {
    timedOut = true;
    void cleaner.terminateGroup();
}, timeoutMs);
for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
        if (interrupted) return;
        interrupted = true;
        clearTimeout(deadline);
        cleaner.terminateGroup().finally(() => {
            cleanupDir();
            process.exit(1);
        });
    });
}
child.on("error", error => {
    clearTimeout(deadline);
    cleaner.terminateGroup().finally(() => {
        cleanupDir();
        console.error(error);
        process.exitCode = 1;
    });
});
child.on("close", async code => {
    clearTimeout(deadline);
    if (interrupted) return;
    await cleaner.terminateGroup();
    if (interrupted) return;
    const result = fs.existsSync(at("result.log")) ? fs.readFileSync(at("result.log"), "utf8") : "VS Code did not run the tests.\n";
    process.stdout.write(result);
    if (timedOut) process.stderr.write(`VS Code attribution host test timed out after ${timeoutMs}ms.\n`);
    cleanupDir();
    process.exitCode = !timedOut && code === 0 && /^done$/m.test(result) && !/^FAIL /m.test(result) ? 0 : 1;
});
