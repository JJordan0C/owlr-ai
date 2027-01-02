// Opens a separate VS Code with this extension and the CLI from target/debug,
// and runs live.cjs inside it. Agents are simulated: nothing leaves the temporary folder.
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const extension = path.resolve(__dirname, "../..");
const exe = process.platform === "win32" ? "owlr.exe" : "owlr";
const cli = process.env.OWLR_CLI_PATH || path.resolve(extension, "../target/debug", exe);
const { createProcessCleaner } = require("./process-group.cjs");

function editor() {
    if (process.env.VSCODE_EXECUTABLE) return process.env.VSCODE_EXECUTABLE;
    if (process.platform === "darwin") {
        // The `code` command is a script inside the application.
        const contents = path.resolve(fs.realpathSync(execFileSync("which", ["code"], { encoding: "utf8" }).trim()), "../../../..");
        const [name] = fs.readdirSync(path.join(contents, "MacOS"));
        return path.join(contents, "MacOS", name);
    }
    throw Error("Set VSCODE_EXECUTABLE to the VS Code program.");
}

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "owlr-")));
const at = (...parts) => path.join(dir, ...parts);
const demo = process.argv.includes("--demo-map");
const map = demo || process.argv.includes("--map");
for (const folder of ["cargo/bin", "user/User", "workspace", "home"]) fs.mkdirSync(at(folder), { recursive: true });
fs.copyFileSync(cli, at("cargo/bin", exe));
if (map && !demo) {
    // Discovery fixture only. The test stops at the provider picker.
    fs.mkdirSync(at("home/.gemini/bin"), { recursive: true });
    fs.copyFileSync(cli, at("home/.gemini/bin", process.platform === "win32" ? "agy.exe" : "agy"));
}
fs.writeFileSync(at("user/User/settings.json"), JSON.stringify({
    // The live fixtures stream LF, including new files with no disk EOL to inherit.
    ...(!map && { "files.eol": "\n" }),
    "owlr.defaultFollow": "auto", "owlr.structureSnapshots": false, "workbench.startupEditor": "none",
    "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoCheckUpdates": false
}));
const env = { ...process.env, HOME: at("home"), USERPROFILE: at("home"), CARGO_HOME: at("cargo"),
    CODEX_HOME: at("home/.codex"), CLAUDE_CONFIG_DIR: at("home/.claude"), OWLR_TEST_LOG: at("result.log") };
for (const name of Object.keys(env)) if (/^(ELECTRON_|VSCODE_|CLAUDE_CODE|OWLR_PORT)/.test(name)) delete env[name];
const workspace = map ? require("./map-fixture.cjs").create(at) : at("workspace");
const tests = demo ? [] : ["--extensionTestsPath=" + path.join(__dirname, map ? "map.cjs" : "live.cjs"), "--disable-workspace-trust"];
if (demo) console.log("Open Owlr AI: Show Project Map in the temporary VS Code window. Closing the window removes the demo.");
const linuxFlags = process.platform === "linux"
    ? ["--disable-gpu", ...(process.env.CI ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])]
    : [];
const detached = process.platform !== "win32";
const editorBin = editor();
const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(editorBin);
const child = spawn(editorBin, [workspace, "--extensionDevelopmentPath=" + extension, ...tests,
    "--user-data-dir=" + at("user"), "--extensions-dir=" + at("extensions"),
    "--skip-welcome", "--skip-release-notes", "--use-inmemory-secretstorage", ...linuxFlags], {
    env, detached, shell, stdio: ["ignore", "ignore", "pipe"]
});
let stderr = "";
child.stderr?.on("data", chunk => {
    if (stderr.length < 65_536) stderr += chunk.toString("utf8");
});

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
const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 180_000;
const deadline = demo ? undefined : setTimeout(() => {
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
    // Keep cleaning the spawned POSIX process group even after the leader exits so
    // helpers that ignore SIGTERM are killed before the runner exits.
    await cleaner.terminateGroup();
    if (interrupted) return;
    const log = fs.existsSync(at("result.log")) ? fs.readFileSync(at("result.log"), "utf8") : "VS Code did not run the tests.\n";
    if (!demo) process.stdout.write(log);
    if (timedOut) process.stderr.write(`VS Code host test timed out after ${timeoutMs}ms.\n`);
    const ok = !timedOut && code === 0 && (demo || (/^done$/m.test(log) && !/^FAIL /m.test(log)));
    if (!ok && stderr.trim()) process.stderr.write(stderr);
    cleanupDir();
    process.exitCode = ok ? 0 : 1;
});
