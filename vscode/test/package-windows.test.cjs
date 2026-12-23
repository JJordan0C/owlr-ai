const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// Inherited from PowerShell 7, PSModulePath would point Windows PowerShell at incompatible modules.
const { PSModulePath, ...cleanEnv } = process.env;
const powershell = (args, env) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", ...args],
    { env: { ...cleanEnv, ...env }, encoding: "utf8" });
const skip = process.platform !== "win32" ? "Windows only"
    : /^(Restricted|AllSigned)/.test(powershell(["-Command", "Get-ExecutionPolicy"]).stdout)
        && "the PowerShell execution policy blocks local scripts";

// Builds a disposable checkout with a fake compiler and both npm shims, then packages it.
function runPackage(t, { draft = false, failTarget = "" } = {}) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "owlr package-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (file, text) => {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
    };
    write("vscode/package.json", '{ "version": "1.2.3" }');
    write("vscode/scripts/package.ps1", fs.readFileSync(path.resolve(__dirname, "../scripts/package.ps1")));
    write("target/x86_64-pc-windows-msvc/release/owlr.exe", "cli");
    write("target/setup.exe", "setup");
    write("installer/build-windows.ps1",
        "param([switch]$ForVsix)\nJoin-Path (Split-Path -Parent $PSScriptRoot) 'target/setup.exe'\n");
    // npm 10.9.3 drops the length of "&" instead of "npx" from the command and runs a package called "px".
    write("shims/npx.ps1", "Write-Host 'npx.ps1: could not determine executable to run'\nexit 1\n");
    write("shims/npx.cmd", '@"%OWLR_TEST_NODE%" "%~dp0npx.cjs" %*\r\n');
    write("shims/npx.cjs", `
        const fs = require("node:fs");
        const args = process.argv.slice(2);
        const bin = fs.existsSync("bin") ? fs.readdirSync("bin").sort() : [];
        fs.appendFileSync(__dirname + "/calls", JSON.stringify({ args, bin }) + "\\n");
        if (process.env.OWLR_TEST_FAIL && args.includes(process.env.OWLR_TEST_FAIL)) process.exit(3);
        fs.writeFileSync(args[args.indexOf("--out") + 1], "vsix");
    `);
    const result = powershell(["-File", path.join(root, "vscode/scripts/package.ps1"),
        "-Repo", "owner/name", ...(draft ? ["-Draft"] : [])], {
        PATH: `${path.join(root, "shims")};${process.env.PATH}`,
        OWLR_TEST_NODE: process.execPath, OWLR_TEST_FAIL: failTarget
    });
    const calls = path.join(root, "shims/calls");
    const dist = path.join(root, "vscode/dist");
    return {
        status: result.status, output: result.stdout + result.stderr, dist,
        calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
        packages: fs.readdirSync(dist).sort(),
        binLeft: fs.existsSync(path.join(root, "vscode/bin"))
    };
}

const vsce = ["--yes", "@vscode/vsce@4.1.1", "package", "--no-dependencies", "--allow-star-activation",
    "--baseImagesUrl", "https://raw.githubusercontent.com/owner/name/main/",
    "--baseContentUrl", "https://github.com/owner/name/blob/main/"];

for (const draft of [false, true]) {
    test(`Windows packaging runs VSCE through npx.cmd when npx.ps1 comes first${draft ? " with -Draft" : ""}`, { skip }, t => {
        const run = runPackage(t, { draft });
        const common = draft ? [...vsce, "--allow-missing-repository"] : vsce;
        assert.equal(run.status, 0, run.output);
        assert.deepEqual(run.calls, [
            { args: [...common, "--target", "win32-x64", "--out", path.join(run.dist, "owlr-1.2.3-win32-x64.vsix")],
                bin: ["owlr-setup.exe", "owlr.exe"] },
            { args: [...common, "--out", path.join(run.dist, "owlr-1.2.3.vsix")], bin: [] }
        ]);
        assert.deepEqual(run.packages, ["owlr-1.2.3-win32-x64.vsix", "owlr-1.2.3.vsix"]);
        assert.equal(run.binLeft, false);
    });
}

test("Windows packaging stops and cleans up when VSCE fails", { skip }, t => {
    const run = runPackage(t, { failTarget: "win32-x64" });
    assert.notEqual(run.status, 0);
    assert.match(run.output, /win32-x64 package failed\./);
    assert.equal(run.calls.length, 1);
    assert.equal(run.binLeft, false);
});
