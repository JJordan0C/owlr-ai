// Bounded cleanup for a spawned VS Code host process and its POSIX process group.
// Even if the leader process exits on SIGTERM, helper processes in the same process
// group may ignore SIGTERM and linger; keep signaling the group until it disappears
// or the bounded grace period expires and SIGKILL terminates the remainder.
const { execFileSync } = require("node:child_process");

function delay(ms) {
    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}

function createProcessCleaner(child, { detached, killGraceMs = 2000, pollMs = 50, postKillMs = 500 } = {}) {
    const pid = child.pid;
    let cleanupPromise = null;

    function isPosixGroupAlive() {
        if (!detached || pid === undefined) return false;
        try {
            process.kill(-pid, 0);
            return true;
        } catch (err) {
            return Boolean(err && err.code === "EPERM");
        }
    }

    function signalTarget(signal) {
        if (pid === undefined) return false;
        try {
            if (detached) {
                process.kill(-pid, signal);
                return true;
            }
            if (process.platform === "win32") {
                try {
                    execFileSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
                } catch {
                    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
                }
                return false;
            }
            if (child.exitCode === null && child.signalCode === null) {
                child.kill(signal);
                return true;
            }
            return false;
        } catch (err) {
            return Boolean(err && err.code === "EPERM");
        }
    }

    async function waitForGroupExit(maxWaitMs) {
        const end = Date.now() + maxWaitMs;
        while (isPosixGroupAlive() && Date.now() < end) {
            await delay(Math.min(pollMs, Math.max(1, end - Date.now())));
        }
        return !isPosixGroupAlive();
    }

    function terminateGroup() {
        if (cleanupPromise) return cleanupPromise;
        cleanupPromise = (async () => {
            if (pid === undefined) return;
            if (!detached) {
                signalTarget("SIGTERM");
                return;
            }
            if (!signalTarget("SIGTERM")) return;
            if (await waitForGroupExit(killGraceMs)) return;
            if (!signalTarget("SIGKILL")) return;
            await waitForGroupExit(postKillMs);
        })();
        return cleanupPromise;
    }

    return { terminateGroup };
}

module.exports = { createProcessCleaner };
