import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";

export function isInside(root: string, file: string): boolean {
    const rel = path.relative(root, file);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Match the physical file against the current window's canonical local roots. */
export async function workspaceFile(candidate: string, roots: Iterable<string>) {
    const file = await realpath(candidate).catch(() => undefined);
    if (!file) return;
    let owner: string | undefined;
    for (const root of roots) {
        if ((!owner || root.length > owner.length) && isInside(root, file)) owner = root;
    }
    if (!owner || !(await stat(file).catch(() => undefined))?.isFile()) return;
    return { file, root: owner };
}
