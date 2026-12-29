const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { changelogProblem } = require("../scripts/check-changelog.cjs");

const changelog = (unreleased, release) => `# Owlr AI changelog\n\n## Unreleased\n${unreleased}\n${release}\n## 0.1.1 - 2020-01-01\n\n- Old.\n`;
const ready = changelog("", "## 0.1.2 - 2020-02-03\n\n### Fixed\n\n- A fix.\n");

test("a changelog ready for the release passes with LF and CRLF", () => {
    assert.equal(changelogProblem(ready, "0.1.2"), undefined);
    assert.equal(changelogProblem(ready.replaceAll("\n", "\r\n"), "0.1.2"), undefined);
});

test("each mistake gets its own error", () => {
    for (const [text, error] of [
        ["# Owlr AI changelog\n", /must be "## Unreleased", found no sections/],
        [ready.replace("## Unreleased\n", ""), /must be "## Unreleased", found "## 0\.1\.2 - 2020-02-03"/],
        ["# Owlr AI changelog\n\n## Unreleased\n", /No section follows "## Unreleased"/],
        [changelog("\n- Pending.\n", "## 0.1.2 - 2020-02-03\n\n- A fix.\n"), /still has notes/],
        [changelog("", ""), /Expected "## 0\.1\.2 - YYYY-MM-DD".*found "## 0\.1\.1 - 2020-01-01"/],
        [ready.replace("## Unreleased", "- Stray.\n\n## Unreleased"), /Move the text above "## Unreleased"/],
        [ready.replace(" - 2020-02-03", ""), /found "## 0\.1\.2"/],
        [ready.replace("2020-02-03", "2020-02-30"), /found "## 0\.1\.2 - 2020-02-30"/],
        [ready.replace("2020-02-03", "2020-13-01"), /found "## 0\.1\.2 - 2020-13-01"/],
        [ready.replace("2020-02-03", "2020-02-03 draft"), /found "## 0\.1\.2 - 2020-02-03 draft"/],
        [changelog("", "## 0.1.2 - 2020-02-03\n\n### Fixed\n"), /"## 0\.1\.2 - 2020-02-03" has no release notes/],
    ]) {
        assert.match(changelogProblem(text, "0.1.2") ?? "no problem", error);
        assert.match(changelogProblem(text.replaceAll("\n", "\r\n"), "0.1.2") ?? "no problem", error);
    }
});

test("the script checks the extension's own files and fails the release step", t => {
    const dir = mkdtempSync(join(tmpdir(), "owlr-changelog-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // A copy with the repository's layout, because the workflow passes no paths.
    const files = [join(dir, "package.json"), join(dir, "CHANGELOG.md")];
    const script = join(dir, "scripts", "check-changelog.cjs");
    mkdirSync(join(dir, "scripts"));
    copyFileSync(join(__dirname, "../scripts/check-changelog.cjs"), script);
    const run = version => {
        writeFileSync(files[0], JSON.stringify({ version }));
        writeFileSync(files[1], ready);
        return spawnSync(process.execPath, [script], { encoding: "utf8" });
    };
    assert.equal(run("0.1.2").status, 0);
    const stale = run("0.1.3");
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /CHANGELOG\.md: Expected "## 0\.1\.3 - YYYY-MM-DD"/);
});
