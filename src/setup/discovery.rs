use std::{
    env,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy)]
pub(super) struct Agent {
    pub id: &'static str,
    pub name: &'static str,
    binary: &'static str,
}

pub(super) const AGENTS: [Agent; 2] = [
    Agent {
        id: "claude-code",
        name: "Claude Code",
        binary: "claude",
    },
    Agent {
        id: "codex",
        name: "Codex",
        binary: "codex",
    },
];

impl Agent {
    pub fn at(self, path: &Path) -> Option<PathBuf> {
        #[cfg(windows)]
        let extensions = [".exe", ".cmd", ".bat", ".ps1"];
        #[cfg(not(windows))]
        let extensions = [""];
        let directory = path.is_dir();
        extensions.iter().find_map(|ext| {
            let name = format!("{}{ext}", self.binary);
            let candidate = if directory {
                path.join(name)
            } else {
                let filename = path.file_name()?.to_str()?;
                if !(if cfg!(windows) {
                    filename.eq_ignore_ascii_case(&name)
                } else {
                    filename == name
                }) {
                    return None;
                }
                path.to_owned()
            };
            let meta = candidate.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o111 == 0 {
                    return None;
                }
            }
            Some(candidate)
        })
    }

    pub fn discover(self) -> Option<PathBuf> {
        let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .filter(|p| p.is_absolute())
            .collect();
        if let Some(home) = env::home_dir() {
            dirs.extend([home.join(".local/bin"), home.join(".cargo/bin")]);
        }
        #[cfg(windows)]
        if let Some(roaming) = env::var_os("APPDATA") {
            dirs.push(PathBuf::from(roaming).join("npm"));
        }
        #[cfg(unix)]
        dirs.extend(["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"].map(PathBuf::from));
        #[cfg(target_os = "macos")]
        if self.id == "codex" {
            dirs.push(PathBuf::from("/Applications/Codex.app/Contents/Resources"));
            if let Some(home) = env::home_dir() {
                dirs.push(home.join("Applications/Codex.app/Contents/Resources"));
            }
        }
        if let Some(path) = dirs.iter().find_map(|dir| self.at(dir)) {
            return Some(path);
        }
        #[cfg(windows)]
        if self.id == "codex" {
            // Same packaged CLI used by the VS Code integration. Its private bin
            // directory is usually absent from a standalone terminal's PATH.
            let ps = PathBuf::from(env::var_os("SystemRoot")?)
                .join("System32/WindowsPowerShell/v1.0/powershell.exe");
            let output = std::process::Command::new(ps).args(["-NoProfile", "-NonInteractive", "-Command",
                "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"])
                .output().ok()?;
            let location = std::str::from_utf8(&output.stdout).ok()?.trim();
            if output.status.success() && Path::new(location).is_absolute() {
                return self.at(&Path::new(location).join("app/resources"));
            }
        }
        None
    }
}
