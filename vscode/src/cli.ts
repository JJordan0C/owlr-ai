import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Host {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    home: string;
    exists(file: string): boolean;
}

const local: Host = { platform: process.platform, env: process.env, home: os.homedir(), exists: existsSync };

function executable(host: Host) {
    return host.platform === "win32" ? "owlr.exe" : "owlr";
}

/**
 * Where `cargo install` and the Windows installer put the CLI. `owlr init`
 * writes this path into the agents' hooks, so it must not move between
 * extension updates: the bundled copy below does.
 */
export function installedCli(host: Host = local) {
    const cargo = host.env.CARGO_HOME || path.join(host.home, ".cargo");
    return path.join(cargo, "bin", executable(host));
}

/** The CLI the extension runs: the installed one, else the copy bundled with the extension, else PATH. */
export function resolveCli(extensionPath: string, host: Host = local) {
    const installed = installedCli(host);
    if (host.exists(installed)) return installed;
    const bundled = path.join(extensionPath, "bin", executable(host));
    return host.exists(bundled) ? bundled : executable(host);
}

/** The Windows installer shipped in the platform package; the universal package has none. */
export function bundledInstaller(extensionPath: string, host: Host = local) {
    const installer = path.join(extensionPath, "bin", "owlr-setup.exe");
    return host.platform === "win32" && host.exists(installer) ? installer : undefined;
}
