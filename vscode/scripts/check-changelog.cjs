// Check that the changelog was moved to the version being released:
// an empty "## Unreleased", then "## X.Y.Z - YYYY-MM-DD" with notes.
// Run: node vscode/scripts/check-changelog.cjs [package.json] [CHANGELOG.md]
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

// Date rolls 2026-02-30 over to March, so compare it with what was written.
function isDate(text) {
    const date = new Date(text);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

/** Return what is wrong with the changelog for this version, or undefined. */
function changelogProblem(changelog, version) {
    const [title, ...sections] = changelog.split(/^## /m);
    const [unreleased, release] = sections.map(section => {
        const [heading, ...body] = section.split("\n");
        return { heading: heading.trim(), body: body.join("\n").trim() };
    });
    if (unreleased?.heading !== "Unreleased") {
        return `The first section must be "## Unreleased", found ${unreleased ? `"## ${unreleased.heading}"` : "no sections"}.`;
    }
    if (title.replace(/^# .*$/m, "").trim()) return `Move the text above "## Unreleased" into a section.`;
    if (unreleased.body) return `"## Unreleased" still has notes. Move them under "## ${version} - YYYY-MM-DD".`;
    if (!release) return `No section follows "## Unreleased". Expected "## ${version} - YYYY-MM-DD".`;
    const [, found, date] = /^(\S+) - (\d{4}-\d{2}-\d{2})$/.exec(release.heading) ?? [];
    if (found !== version || !isDate(date)) return `Expected "## ${version} - YYYY-MM-DD" after "## Unreleased", found "## ${release.heading}".`;
    // Subheadings such as "### Fixed" are not notes.
    if (!release.body.replace(/^#+ .*$/gm, "").trim()) return `"## ${release.heading}" has no release notes.`;
}

if (require.main === module) {
    const [manifest = join(__dirname, "../package.json"), changelog = join(__dirname, "../CHANGELOG.md")] = process.argv.slice(2);
    const { version } = JSON.parse(readFileSync(manifest, "utf8"));
    const problem = changelogProblem(readFileSync(changelog, "utf8"), version);
    if (problem) {
        console.error(`${changelog}: ${problem}`);
        process.exit(1);
    }
    console.log(`The changelog has release notes for ${version}.`);
}

module.exports = { changelogProblem };
