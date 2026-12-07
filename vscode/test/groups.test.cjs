const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { groupCommit } = require("../out/group-git");

test("a group gets the commit that changed every file to its recorded contents", async () => {
    const files = ["a.ts", "b.ts"].map(name => ({
        repo: "/project", name, base: "before", digest: createHash("sha256").update(name + "\n").digest("hex")
    }));
    const readGit = async (_repo, command, ...args) => {
        switch (command) {
            case "log":
                assert.ok(args.includes("before..HEAD"));
                return "partial\ndifferent\nmatched\n";
            case "diff-tree": return args.at(-1) === "partial" ? "a.ts\0" : "a.ts\0b.ts\0";
            case "cat-file": {
                const [commit, name] = args.at(-1).split(":");
                return commit === "different" && name === "b.ts" ? "other" : name + "\r\n";
            }
            default: throw Error(command);
        }
    };
    assert.equal(await groupCommit(files, readGit), "matched");
    const historyReads = [];
    const emptyHistory = async (_repo, command) => {
        historyReads.push(command);
        return "";
    };
    assert.equal(await groupCommit(files, emptyHistory), undefined);
    assert.deepEqual(historyReads, ["log"]);
    files[1].repo = "/other";
    assert.equal(await groupCommit(files, readGit), undefined);
});
