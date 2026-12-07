import { existsSync, watch, watchFile, unwatchFile, FSWatcher } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

/** Observe the same per-user marker that `owlr watch vscode` updates. */
export function watchVsCodeSetting(onChange: (enabled: boolean) => void, home = homedir()) {
    const dir = path.join(home, ".owlr");
    const name = "vscode-watch.off";
    const marker = path.join(dir, name);
    let previous: boolean | undefined;
    function refresh() {
        const enabled = !existsSync(marker);
        if (previous !== enabled) {
            previous = enabled;
            onChange(enabled);
        }
    }
    let watcher: FSWatcher | undefined;
    function poll() {
        watcher?.close();
        watcher = undefined;
        watchFile(marker, { persistent: false, interval: 250 }, refresh);
        refresh();
    }
    try {
        watcher = watch(dir, { persistent: false }, (_, file) => {
            if (!file || file === name) refresh();
        });
        watcher.once("error", poll);
    } catch {
        // A new installation may not have a settings directory yet.
        poll();
    }
    refresh();
    return { dispose() {
        if (watcher) watcher.close();
        else unwatchFile(marker, refresh);
    } };
}
