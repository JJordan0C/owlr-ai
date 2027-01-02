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
    write("vscode/CHANGELOG.md", "# Changelog\n\n## 1.2.3\n- Test release\n");
    write("vscode/scripts/package.ps1", fs.readFileSync(path.resolve(__dirname, "../scripts/package.ps1")));
    write("vscode/scripts/verify-vsix.cjs", fs.readFileSync(path.resolve(__dirname, "../scripts/verify-vsix.cjs")));
    write("target/x86_64-pc-windows-msvc/release/owlr.exe", "cli");
    write("target/setup.exe", "setup");
    write("installer/build-windows.ps1",
        "param([switch]$ForVsix)\nJoin-Path (Split-Path -Parent $PSScriptRoot) 'target/setup.exe'\n");
    // npm 10.9.3 drops the length of "&" instead of "npx" from the command and runs a package called "px".
    write("shims/npx.ps1", "Write-Host 'npx.ps1: could not determine executable to run'\nexit 1\n");
    write("shims/npx.cmd", '@"%OWLR_TEST_NODE%" "%~dp0npx.cjs" %*\r\n');
    write("shims/npx.cjs", `
        const fs = require("node:fs");
        const path = require("node:path");
        const args = process.argv.slice(2);
        const bin = fs.existsSync("bin") ? fs.readdirSync("bin").sort() : [];
        fs.appendFileSync(__dirname + "/calls", JSON.stringify({ args, bin }) + "\\n");
        if (process.env.OWLR_TEST_FAIL && args.includes(process.env.OWLR_TEST_FAIL)) process.exit(3);
        const pkgText = fs.readFileSync("package.json", "utf8");
        const version = JSON.parse(pkgText).version;
        const targetIdx = args.indexOf("--target");
        const targetAttr = targetIdx >= 0 ? ' TargetPlatform="' + args[targetIdx + 1] + '"' : "";
        const manifest = '<?xml version="1.0" encoding="utf-8"?><PackageManifest Version="2.0.0"><Metadata><Identity Language="en-US" Id="owlr" Version="' + version + '" Publisher="JJordan0C"' + targetAttr + ' /></Metadata></PackageManifest>';
        const files = [
            ["extension.vsixmanifest", Buffer.from(manifest, "utf8")],
            ["extension/package.json", Buffer.from(pkgText, "utf8")],
            ["extension/CHANGELOG.md", fs.readFileSync("CHANGELOG.md")],
            ...bin.map(name => ["extension/bin/" + name, fs.readFileSync(path.join("bin", name))])
        ];
        const crc32 = buf => {
            let c = 0xffffffff;
            for (let i = 0; i < buf.length; i++) {
                c ^= buf[i];
                for (let b = 0; b < 8; b++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
            }
            return (c ^ 0xffffffff) >>> 0;
        };
        const locals = [], centrals = [];
        let offset = 0;
        for (const [name, data] of files) {
            const nameBuf = Buffer.from(name, "utf8");
            const crc = crc32(data);
            const local = Buffer.alloc(30 + nameBuf.length);
            local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
            local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
            local.writeUInt16LE(nameBuf.length, 26); nameBuf.copy(local, 30);
            locals.push(local, data);
            const central = Buffer.alloc(46 + nameBuf.length);
            central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
            central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
            central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42); nameBuf.copy(central, 46);
            centrals.push(central);
            offset += local.length + data.length;
        }
        const centralBuf = Buffer.concat(centrals);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
        eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
        fs.writeFileSync(args[args.indexOf("--out") + 1], Buffer.concat([...locals, centralBuf, eocd]));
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
